import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import type { WorkflowDefinition, WorkflowNode } from "@rakazo/contracts";
import {
  WorkflowDefinitionSchema,
  WorkflowNodeExecutionSchema,
  workflowNodePorts,
} from "@rakazo/contracts";
import type { WorkflowExecutorOverrides, WorkflowNodeExecutorContext } from "@rakazo/core";
import {
  assertWorkflowNodeTransition,
  assertWorkflowRunTransition,
  createWorkflowNodeExecutorRegistry,
  validateWorkflowDefinition,
  WorkflowRetryableError,
} from "@rakazo/core";
import type { HeldLease, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendWorkflowRunEvent,
  assertLeaseHeld,
  LeaseHeldError,
  runAsSystem,
  runAsTenant,
  withLease,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { availableNodes, nodeRunInput, TERMINAL_NODE_STATES } from "./engine-dag.js";
import {
  attemptHistory,
  ensureJsonObject,
  executionVariables,
  runInputFromStorage,
  safeError,
  safeLogs,
  withAttempt,
} from "./engine-data.js";
import { executeWorkflowHttpRequest } from "./http-request.js";

const RUN_LEASE_MS = 45_000;
const RUN_BACKUP_MARGIN_MS = 15_000;
const NODE_CONCURRENCY = 4;
const MAX_RUN_DURATION_MS = 25 * 60 * 60_000;
const TERMINAL_RUN_STATES = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

type WorkflowEngine = {
  /** Starts in this process immediately; the transactionally scheduled Graphile job is recovery. */
  start(runId: string): void;
  /** Runs a durable Graphile continuation, returning immediately if local work owns the lease. */
  continueRun(runId: string): Promise<void>;
  /** Aborts work held by this process; the durable cancellation flag covers other processes. */
  cancel(runId: string): void;
  stop(): Promise<void>;
};

function workflowJob(runId: string, availableAt: Date): BackgroundJob {
  return {
    name: "workflow.continue",
    payload: { runId },
    availableAt,
    replaceKey: `workflow:${runId}`,
    maxAttempts: 25,
  };
}

function timeoutForNode(node: WorkflowNode): number {
  const seconds =
    node.execution?.timeoutSeconds ??
    (node.type === "executor.http_request" ? node.config.timeoutSeconds : 30);
  return Math.min(Math.max(seconds, 1), 300) * 1_000;
}

function maxAttemptsForNode(node: WorkflowNode): number {
  return Math.min(Math.max(node.execution?.maxAttempts ?? 1, 1), 5);
}

function retryDelayForNode(node: WorkflowNode): number {
  return Math.min(Math.max(node.execution?.retryDelaySeconds ?? 1, 0), 60) * 1_000;
}

export function createWorkflowEngine(deps: {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  executors?: WorkflowExecutorOverrides;
}): WorkflowEngine {
  const active = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  let stopping = false;

  async function notify(spaceId: string) {
    await deps.events?.publishSpaceChange?.(spaceId, "workflows");
  }

  async function withTenant(
    runId: string,
    work: (tenant: { spaceId: string; userId: string }) => Promise<void>,
  ) {
    const owner = await runAsSystem("find workflow execution owner", () =>
      deps.prisma.workflowRun.findUnique({
        where: { id: runId },
        select: { spaceId: true, triggeredByUserId: true },
      }),
    );
    if (!owner) return;
    return runAsTenant({ spaceId: owner.spaceId, userId: owner.triggeredByUserId }, () =>
      work({ spaceId: owner.spaceId, userId: owner.triggeredByUserId }),
    );
  }

  async function updateRunEvent(
    tx: Prisma.TransactionClient,
    input: {
      runId: string;
      spaceId: string;
      type: string;
      nodeId?: string;
      data?: Record<string, unknown>;
    },
  ) {
    await appendWorkflowRunEvent(tx, input);
  }

  async function continueScoped(
    runId: string,
    tenant: { spaceId: string; userId: string },
    controller: AbortController,
  ): Promise<void> {
    let heldLease: HeldLease | undefined;
    try {
      await withLease(
        deps.prisma,
        `workflow-run:${runId}`,
        {
          ttlMs: RUN_LEASE_MS,
          onRenew: async () => {
            const state = await deps.prisma.workflowRun.findFirst({
              where: { id: runId, spaceId: tenant.spaceId },
              select: { cancellationRequestedAt: true, status: true, startedAt: true },
            });
            if (!state || TERMINAL_RUN_STATES.has(state.status)) return false;
            if (state.cancellationRequestedAt && !controller.signal.aborted)
              controller.abort(new Error("Workflow cancellation requested"));
            if (
              state.startedAt &&
              Date.now() - state.startedAt.getTime() > MAX_RUN_DURATION_MS &&
              !controller.signal.aborted
            )
              controller.abort(new Error("Workflow exceeded the 25 hour execution limit"));
            if (!heldLease) return true;

            const now = new Date();
            const expiresAt = new Date(now.getTime() + RUN_LEASE_MS);
            const waiting = await deps.prisma.workflowNodeRun.findMany({
              where: {
                workflowRunId: runId,
                spaceId: tenant.spaceId,
                wakeAt: { gt: now },
                status: { in: ["WAITING", "READY"] },
              },
              select: { wakeAt: true },
            });
            const nextWake = waiting.reduce<Date | undefined>(
              (min, row) => (row.wakeAt && (!min || row.wakeAt < min) ? row.wakeAt : min),
              undefined,
            );
            const backupAt =
              nextWake && nextWake < expiresAt
                ? nextWake
                : new Date(expiresAt.getTime() + RUN_BACKUP_MARGIN_MS);
            await deps.prisma.$transaction(async (tx) => {
              await assertLeaseHeld(tx, heldLease!);
              await deps.jobs.enqueueIn(tx, workflowJob(runId, backupAt));
            });
            return true;
          },
        },
        async (lease) => {
          heldLease = lease;
          try {
            const runSignal = AbortSignal.any([lease.signal, controller.signal]);
            await runUnderLease(runId, tenant, lease, runSignal);
          } catch (error) {
            const state = await deps.prisma.workflowRun.findFirst({
              where: { id: runId, spaceId: tenant.spaceId },
              select: { cancellationRequestedAt: true, status: true, startedAt: true },
            });
            if (!state || TERMINAL_RUN_STATES.has(state.status)) return;
            if (state.cancellationRequestedAt && state.status === "RUNNING")
              await settleRun(runId, tenant.spaceId, lease, "CANCELLED", "Execution cancelled");
            else if (
              state.status === "RUNNING" &&
              state.startedAt &&
              Date.now() - state.startedAt.getTime() > MAX_RUN_DURATION_MS
            )
              await settleRun(
                runId,
                tenant.spaceId,
                lease,
                "FAILED",
                "Workflow exceeded the 25 hour execution limit",
              );
            else if (stopping && state.status === "RUNNING") {
              const wakeAt = new Date(Date.now() + RUN_LEASE_MS + RUN_BACKUP_MARGIN_MS);
              await deps.prisma.$transaction(async (tx) => {
                await assertLeaseHeld(tx, lease);
                await tx.workflowRun.updateMany({
                  where: { id: runId, spaceId: tenant.spaceId, status: "RUNNING" },
                  data: { wakeAt },
                });
                await deps.jobs.enqueueIn(tx, workflowJob(runId, wakeAt));
              });
            } else throw error;
          } finally {
            await notify(tenant.spaceId);
          }
        },
      );
    } catch (error) {
      if (error instanceof LeaseHeldError) return;
      const state = await deps.prisma.workflowRun.findFirst({
        where: { id: runId, spaceId: tenant.spaceId },
        select: { status: true, wakeAt: true },
      });
      if (state?.status === "RUNNING" && !stopping) {
        const wakeAt = new Date(Date.now() + RUN_LEASE_MS + RUN_BACKUP_MARGIN_MS);
        await deps.prisma.$transaction(async (tx) => {
          await tx.workflowRun.updateMany({
            where: { id: runId, spaceId: tenant.spaceId, status: "RUNNING" },
            data: { wakeAt },
          });
          await deps.jobs.enqueueIn(tx, workflowJob(runId, wakeAt));
        });
      }
      throw error;
    }
  }

  async function runUnderLease(
    runId: string,
    tenant: { spaceId: string; userId: string },
    lease: HeldLease,
    runSignal: AbortSignal,
  ) {
    const claimed = await deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM workflow_runs WHERE id = ${runId} AND "spaceId" = ${tenant.spaceId} FOR UPDATE
      `;
      await assertLeaseHeld(tx, lease);
      const run = await tx.workflowRun.findFirst({
        where: { id: runId, spaceId: tenant.spaceId },
        include: { version: true, nodeRuns: true },
      });
      if (!run || TERMINAL_RUN_STATES.has(run.status)) return null;
      if (run.wakeAt && run.wakeAt > new Date()) return null;

      const interrupted = run.nodeRuns.find((nodeRun) => nodeRun.status === "RUNNING");
      if (interrupted) {
        const failure =
          "Execution was interrupted while this node was running; its external side effect may have happened.";
        const now = new Date();
        const history = attemptHistory(interrupted.history, interrupted.id);
        const lastAttempt = history.at(-1);
        if (lastAttempt?.status === "RUNNING")
          await tx.workflowNodeRun.update({
            where: { id: interrupted.id },
            data: {
              status: "FAILED",
              error: failure,
              completedAt: now,
              history: withAttempt(history, lastAttempt.attempt, {
                status: "FAILED",
                error: failure,
                completedAt: now.toISOString(),
                durationMs: now.getTime() - Date.parse(lastAttempt.startedAt),
                logs: [{ level: "error", message: failure }],
              }),
            },
          });
        else
          await tx.workflowNodeRun.updateMany({
            where: {
              workflowRunId: runId,
              spaceId: tenant.spaceId,
              nodeId: interrupted.nodeId,
              status: "RUNNING",
            },
            data: { status: "FAILED", error: failure, completedAt: now },
          });
        assertWorkflowRunTransition(run.status, "FAILED");
        for (const nodeStatus of ["PENDING", "READY", "WAITING"] as const)
          assertWorkflowNodeTransition(nodeStatus, "SKIPPED");
        await tx.workflowNodeRun.updateMany({
          where: {
            workflowRunId: runId,
            spaceId: tenant.spaceId,
            status: { in: ["PENDING", "READY", "WAITING"] },
          },
          data: { status: "SKIPPED", completedAt: now },
        });
        await tx.workflowRun.update({
          where: { id: runId },
          data: {
            status: "FAILED",
            error: failure,
            completedAt: now,
            durationMs: run.startedAt ? now.getTime() - run.startedAt.getTime() : 0,
          },
        });
        await updateRunEvent(tx, {
          runId,
          spaceId: tenant.spaceId,
          type: "node.failed",
          nodeId: interrupted.nodeId,
          data: { error: failure },
        });
        await updateRunEvent(tx, {
          runId,
          spaceId: tenant.spaceId,
          type: "run.failed",
          nodeId: interrupted.nodeId,
          data: { error: failure },
        });
        await deps.jobs.cancelIn(tx, `workflow:${runId}`);
        return null;
      }

      if (run.cancellationRequestedAt) {
        const now = new Date();
        assertWorkflowRunTransition(run.status, "CANCELLED");
        for (const nodeRun of run.nodeRuns) {
          if (["PENDING", "READY", "WAITING"].includes(nodeRun.status))
            assertWorkflowNodeTransition(nodeRun.status, "CANCELLED");
        }
        await tx.workflowRun.update({
          where: { id: runId },
          data: { status: "CANCELLED", completedAt: now },
        });
        await tx.workflowNodeRun.updateMany({
          where: {
            workflowRunId: runId,
            spaceId: tenant.spaceId,
            status: { in: ["PENDING", "READY", "WAITING"] },
          },
          data: { status: "CANCELLED", completedAt: now },
        });
        await updateRunEvent(tx, { runId, spaceId: tenant.spaceId, type: "run.cancelled" });
        await deps.jobs.cancelIn(tx, `workflow:${runId}`);
        return null;
      }

      let definition: WorkflowDefinition;
      let runInput: Record<string, unknown>;
      try {
        definition = WorkflowDefinitionSchema.parse(run.version.definition);
        const issues = validateWorkflowDefinition(definition, true);
        if (issues.length > 0) throw new Error("Workflow definition is invalid");
        runInput = runInputFromStorage(run.input, run.id);
      } catch {
        const now = new Date();
        const failure = "Published workflow definition or execution input is invalid";
        assertWorkflowRunTransition(run.status, "FAILED");
        for (const nodeRun of run.nodeRuns) {
          if (["PENDING", "READY", "WAITING"].includes(nodeRun.status))
            assertWorkflowNodeTransition(nodeRun.status, "SKIPPED");
        }
        await tx.workflowNodeRun.updateMany({
          where: {
            workflowRunId: runId,
            spaceId: tenant.spaceId,
            status: { in: ["PENDING", "READY", "WAITING"] },
          },
          data: { status: "SKIPPED", completedAt: now },
        });
        await tx.workflowRun.update({
          where: { id: runId },
          data: {
            status: "FAILED",
            error: failure,
            completedAt: now,
            durationMs: run.startedAt ? now.getTime() - run.startedAt.getTime() : 0,
          },
        });
        await updateRunEvent(tx, {
          runId,
          spaceId: tenant.spaceId,
          type: "run.failed",
          data: { error: failure },
        });
        await deps.jobs.cancelIn(tx, `workflow:${runId}`);
        return null;
      }

      const now = new Date();
      const wasQueued = run.status === "QUEUED";
      assertWorkflowRunTransition(run.status, "RUNNING");
      await tx.workflowRun.update({
        where: { id: runId },
        data: { status: "RUNNING", startedAt: run.startedAt ?? now, wakeAt: null },
      });
      if (wasQueued)
        await updateRunEvent(tx, {
          runId,
          spaceId: tenant.spaceId,
          type: "run.started",
          data: { workflowVersion: run.workflowVersion },
        });
      return {
        spaceId: tenant.spaceId,
        definition,
        runInput,
        workflow: {
          id: run.workflowId,
          runId: run.id,
          version: run.workflowVersion,
          triggerSource: run.triggerSource,
        },
      };
    });
    if (!claimed) return;
    await notify(claimed.spaceId);
    try {
      await runScheduler(
        runId,
        tenant.spaceId,
        lease,
        claimed.definition,
        claimed.runInput,
        claimed.workflow,
        runSignal,
      );
    } finally {
      await notify(tenant.spaceId);
    }
  }

  async function loadState(runId: string, spaceId: string) {
    return deps.prisma.workflowRun.findFirst({
      where: { id: runId, spaceId },
      include: { nodeRuns: true },
    });
  }

  async function markSkipped(runId: string, spaceId: string, lease: HeldLease, nodeIds: string[]) {
    if (!nodeIds.length) return;
    await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      const now = new Date();
      for (const nodeId of nodeIds) {
        assertWorkflowNodeTransition("PENDING", "SKIPPED");
        assertWorkflowNodeTransition("READY", "SKIPPED");
        const updated = await tx.workflowNodeRun.updateMany({
          where: { workflowRunId: runId, spaceId, nodeId, status: { in: ["PENDING", "READY"] } },
          data: { status: "SKIPPED", completedAt: now },
        });
        if (updated.count)
          await updateRunEvent(tx, { runId, spaceId, type: "node.skipped", nodeId });
      }
    });
  }

  async function completeDueWaits(runId: string, spaceId: string, lease: HeldLease) {
    const now = new Date();
    await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      const due = await tx.workflowNodeRun.findMany({
        where: { workflowRunId: runId, spaceId, status: "WAITING", wakeAt: { lte: now } },
      });
      for (const nodeRun of due) {
        assertWorkflowNodeTransition(nodeRun.status, "COMPLETED");
        const history = attemptHistory(nodeRun.history, nodeRun.id);
        const lastAttempt = history.at(-1);
        const updatedHistory = lastAttempt
          ? withAttempt(history, lastAttempt.attempt, {
              status: "COMPLETED",
              completedAt: now.toISOString(),
              durationMs: Date.parse(now.toISOString()) - Date.parse(lastAttempt.startedAt),
            })
          : history;
        await tx.workflowNodeRun.update({
          where: { id: nodeRun.id },
          data: {
            status: "COMPLETED",
            wakeAt: null,
            completedAt: now,
            durationMs: nodeRun.startedAt ? now.getTime() - nodeRun.startedAt.getTime() : 0,
            history: updatedHistory,
          },
        });
        await updateRunEvent(tx, {
          runId,
          spaceId,
          type: "node.completed",
          nodeId: nodeRun.nodeId,
          data: { resumed: true },
        });
      }
    });
  }

  async function runScheduler(
    runId: string,
    spaceId: string,
    lease: HeldLease,
    definition: WorkflowDefinition,
    runInput: Record<string, unknown>,
    workflow: { id: string; runId: string; version: number; triggerSource: string },
    signal: AbortSignal,
  ) {
    const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
    const registry = createWorkflowNodeExecutorRegistry({
      "executor.http_request": (context) => executeWorkflowHttpRequest(context),
      ...deps.executors,
    });
    while (!signal.aborted) {
      const run = await loadState(runId, spaceId);
      if (!run || TERMINAL_RUN_STATES.has(run.status)) return;
      if (run.cancellationRequestedAt) {
        await settleRun(runId, spaceId, lease, "CANCELLED", "Execution cancelled");
        return;
      }
      await completeDueWaits(runId, spaceId, lease);
      const state = (await loadState(runId, spaceId))!;
      const candidates = availableNodes(definition, state.nodeRuns, new Date());
      await markSkipped(runId, spaceId, lease, candidates.skipped);
      if (candidates.ready.length) {
        const batch = candidates.ready.slice(0, NODE_CONCURRENCY);
        const outcomes = await Promise.all(
          batch.map((nodeId) => {
            const node = nodes.get(nodeId)!;
            return executeNode(
              runId,
              spaceId,
              lease,
              node,
              definition,
              runInput,
              state.nodeRuns,
              registry[node.type],
              workflow,
              signal,
            );
          }),
        );
        if (outcomes.includes("failed")) {
          if (signal.aborted) throw signal.reason ?? new Error("Workflow execution was aborted");
          await settleRun(runId, spaceId, lease, "FAILED", "One or more workflow nodes failed");
          return;
        }
        continue;
      }
      const after = await loadState(runId, spaceId);
      if (!after) return;
      if (after.nodeRuns.every((nodeRun) => TERMINAL_NODE_STATES.has(nodeRun.status))) {
        const outgoing = new Set(definition.edges.map((edge) => edge.source));
        const output = Object.fromEntries(
          after.nodeRuns
            .filter((nodeRun) => !outgoing.has(nodeRun.nodeId) && nodeRun.status === "COMPLETED")
            .map((nodeRun) => [nodeRun.nodeId, nodeRun.output]),
        );
        try {
          ensureJsonObject(output, "Workflow output");
          await settleRun(runId, spaceId, lease, "COMPLETED", null, output);
        } catch (error) {
          await settleRun(runId, spaceId, lease, "FAILED", safeError(error));
        }
        return;
      }
      const wakeAt = after.nodeRuns.reduce<Date | undefined>(
        (min, nodeRun) =>
          nodeRun.wakeAt && nodeRun.wakeAt > new Date() && (!min || nodeRun.wakeAt < min)
            ? nodeRun.wakeAt
            : min,
        undefined,
      );
      if (wakeAt) {
        await deps.prisma.$transaction(async (tx) => {
          await assertLeaseHeld(tx, lease);
          await tx.workflowRun.updateMany({
            where: { id: runId, spaceId },
            data: { wakeAt },
          });
          await deps.jobs.enqueueIn(tx, workflowJob(runId, wakeAt));
        });
        return;
      }
      await settleRun(
        runId,
        spaceId,
        lease,
        "FAILED",
        "Workflow stopped with nodes that have unsatisfied dependencies",
      );
      return;
    }
  }

  async function executeNode(
    runId: string,
    spaceId: string,
    lease: HeldLease,
    node: WorkflowNode,
    definition: WorkflowDefinition,
    runInput: Record<string, unknown>,
    nodeRuns: readonly { nodeId: string; status: string; output: unknown }[],
    executor: (context: WorkflowNodeExecutorContext) => Promise<{
      output: Record<string, unknown>;
      activePorts?: string[];
      waitUntil?: Date;
      logs?: { level: "info" | "warning" | "error"; message: string }[];
    }>,
    workflow: { id: string; runId: string; version: number; triggerSource: string },
    runSignal: AbortSignal,
  ): Promise<"completed" | "waiting" | "retry" | "failed"> {
    if (runSignal.aborted) return "failed";
    let prepared: ReturnType<typeof nodeRunInput>;
    let input: Record<string, unknown>;
    try {
      prepared = nodeRunInput(node, definition, runInput, nodeRuns);
      input = ensureJsonObject(prepared.input, "Node input");
    } catch (error) {
      if (runSignal.aborted) throw runSignal.reason ?? error;
      const now = new Date();
      const message = safeError(error);
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        const current = await tx.workflowNodeRun.findFirst({
          where: { workflowRunId: runId, spaceId, nodeId: node.id },
          select: { id: true, status: true },
        });
        if (!current || !["PENDING", "READY"].includes(current.status)) return;
        assertWorkflowNodeTransition(current.status, "FAILED");
        await tx.workflowNodeRun.update({
          where: { id: current.id },
          data: { status: "FAILED", error: message, completedAt: now },
        });
        await updateRunEvent(tx, {
          runId,
          spaceId,
          type: "node.failed",
          nodeId: node.id,
          data: { error: message },
        });
      });
      return "failed";
    }
    const start = await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      const current = await tx.workflowNodeRun.findFirst({
        where: { workflowRunId: runId, spaceId, nodeId: node.id },
        select: { id: true, history: true, status: true, startedAt: true },
      });
      if (!current || !["PENDING", "READY"].includes(current.status)) return null;
      assertWorkflowNodeTransition(current.status, "RUNNING");
      const history = attemptHistory(current.history, current.id);
      const attempt = history.length + 1;
      const now = new Date();
      const newHistory = WorkflowNodeExecutionSchema.shape.attemptRecords.parse([
        ...history,
        {
          attempt,
          status: "RUNNING" as const,
          input,
          output: null,
          error: null,
          logs: [],
          startedAt: now.toISOString(),
          completedAt: null,
          durationMs: null,
        },
      ]);
      await tx.workflowNodeRun.update({
        where: { id: current.id },
        data: {
          status: "RUNNING",
          history: newHistory,
          input: input as Prisma.InputJsonValue,
          startedAt: current.startedAt ?? now,
          error: null,
          wakeAt: null,
        },
      });
      await updateRunEvent(tx, {
        runId,
        spaceId,
        type: "node.started",
        nodeId: node.id,
        data: { attempt },
      });
      return {
        id: current.id,
        attempt,
        history: newHistory,
        startedAt: current.startedAt ?? now,
        attemptStartedAt: now,
      };
    });
    if (!start) return "completed";
    await notify(spaceId);

    const controller = new AbortController();
    const signal = AbortSignal.any([runSignal, controller.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error("Workflow step timed out");
          controller.abort(error);
          reject(error);
        }, timeoutForNode(node));
        timer.unref?.();
      });
      const aborted = new Promise<never>((_resolve, reject) => {
        abortHandler = () => reject(signal.reason ?? new Error("Workflow node was cancelled"));
        if (signal.aborted) abortHandler();
        else signal.addEventListener("abort", abortHandler, { once: true });
      });
      const execution = executor({
        node,
        runInput,
        variables: executionVariables(runInput),
        predecessorOutputs: prepared.predecessorOutputs,
        workflow,
        signal,
      });
      const result = await Promise.race([execution, timeout, aborted]);
      const output = ensureJsonObject(result.output, "Node output");
      const activePorts = result.activePorts ?? workflowNodePorts(node).outputs.map(({ id }) => id);
      const now = new Date();
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        if (result.waitUntil && result.waitUntil > now) {
          assertWorkflowNodeTransition("RUNNING", "WAITING");
          const logs = safeLogs(result.logs);
          await tx.workflowNodeRun.update({
            where: { id: start.id },
            data: {
              status: "WAITING",
              output: output as Prisma.InputJsonValue,
              activePorts,
              wakeAt: result.waitUntil,
              history: withAttempt(start.history, start.attempt, {
                status: "WAITING",
                output,
                logs,
              }),
            },
          });
          const currentRun = await tx.workflowRun.findFirst({
            where: { id: runId, spaceId },
            select: { wakeAt: true },
          });
          const wakeAt =
            currentRun?.wakeAt && currentRun.wakeAt < result.waitUntil
              ? currentRun.wakeAt
              : result.waitUntil;
          await tx.workflowRun.updateMany({
            where: { id: runId, spaceId },
            data: { wakeAt },
          });
          await updateRunEvent(tx, {
            runId,
            spaceId,
            type: "node.waiting",
            nodeId: node.id,
            data: { resumeAt: result.waitUntil.toISOString() },
          });
          await deps.jobs.enqueueIn(tx, workflowJob(runId, wakeAt));
          return;
        }
        assertWorkflowNodeTransition("RUNNING", "COMPLETED");
        await tx.workflowNodeRun.update({
          where: { id: start.id },
          data: {
            status: "COMPLETED",
            output: output as Prisma.InputJsonValue,
            activePorts,
            completedAt: now,
            durationMs: now.getTime() - start.startedAt.getTime(),
            history: withAttempt(start.history, start.attempt, {
              status: "COMPLETED",
              output,
              logs: safeLogs(result.logs),
              completedAt: now.toISOString(),
              durationMs: now.getTime() - start.attemptStartedAt.getTime(),
            }),
          },
        });
        await updateRunEvent(tx, {
          runId,
          spaceId,
          type: "node.completed",
          nodeId: node.id,
          data: { attempt: start.attempt },
        });
      });
      return result.waitUntil && result.waitUntil > now ? "waiting" : "completed";
    } catch (error) {
      if (stopping && runSignal.aborted) throw error;
      const cancelling =
        runSignal.aborted &&
        Boolean(
          (
            await deps.prisma.workflowRun.findFirst({
              where: { id: runId, spaceId },
              select: { cancellationRequestedAt: true },
            })
          )?.cancellationRequestedAt,
        );
      const message = safeError(error);
      const retryable =
        !cancelling &&
        error instanceof WorkflowRetryableError &&
        start.attempt < maxAttemptsForNode(node);
      const now = new Date();
      const wakeAt = retryable ? new Date(now.getTime() + retryDelayForNode(node)) : undefined;
      const nodeStatus = cancelling ? "CANCELLED" : retryable ? "READY" : "FAILED";
      assertWorkflowNodeTransition("RUNNING", nodeStatus);
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        await tx.workflowNodeRun.update({
          where: { id: start.id },
          data: {
            status: nodeStatus,
            error: cancelling ? null : message,
            completedAt: retryable ? null : now,
            ...(wakeAt ? { wakeAt } : {}),
            ...(!retryable ? { durationMs: now.getTime() - start.startedAt.getTime() } : {}),
            history: withAttempt(start.history, start.attempt, {
              status: cancelling ? "CANCELLED" : "FAILED",
              error: cancelling ? null : message,
              logs: cancelling
                ? [{ level: "info", message: "Node cancelled" }]
                : [{ level: "error", message }],
              completedAt: now.toISOString(),
              durationMs: now.getTime() - start.attemptStartedAt.getTime(),
            }),
          },
        });
        await updateRunEvent(tx, {
          runId,
          spaceId,
          type: cancelling ? "node.cancelled" : retryable ? "node.retry_scheduled" : "node.failed",
          nodeId: node.id,
          data: {
            attempt: start.attempt,
            ...(wakeAt ? { retryAt: wakeAt.toISOString() } : {}),
            ...(!cancelling ? { error: message } : {}),
          },
        });
        if (wakeAt) {
          await tx.workflowRun.updateMany({
            where: { id: runId, spaceId },
            data: { wakeAt },
          });
          await deps.jobs.enqueueIn(tx, workflowJob(runId, wakeAt));
        }
      });
      return cancelling ? "failed" : retryable ? "retry" : "failed";
    } finally {
      if (timer) clearTimeout(timer);
      if (abortHandler) signal.removeEventListener("abort", abortHandler);
    }
  }

  async function settleRun(
    runId: string,
    spaceId: string,
    lease: HeldLease,
    status: "COMPLETED" | "FAILED" | "CANCELLED",
    error: string | null,
    output: Record<string, unknown> = {},
  ) {
    await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      const now = new Date();
      const current = await tx.workflowRun.findFirst({
        where: { id: runId, spaceId },
        select: { startedAt: true, status: true },
      });
      if (!current) return;
      assertWorkflowRunTransition(current.status, status);
      await tx.workflowRun.update({
        where: { id: runId },
        data: {
          status,
          output: output as Prisma.InputJsonValue,
          error,
          completedAt: now,
          durationMs: current?.startedAt ? now.getTime() - current.startedAt.getTime() : 0,
          wakeAt: null,
        },
      });
      for (const nodeStatus of ["PENDING", "READY", "WAITING"] as const)
        assertWorkflowNodeTransition(nodeStatus, status === "CANCELLED" ? "CANCELLED" : "SKIPPED");
      await tx.workflowNodeRun.updateMany({
        where: {
          workflowRunId: runId,
          spaceId,
          status: { in: ["PENDING", "READY", "WAITING"] },
        },
        data: { status: status === "CANCELLED" ? "CANCELLED" : "SKIPPED", completedAt: now },
      });
      await updateRunEvent(tx, {
        runId,
        spaceId,
        type: `run.${status.toLowerCase()}`,
        data: { ...(error ? { error } : {}), output },
      });
      await deps.jobs.cancelIn(tx, `workflow:${runId}`);
    });
  }

  async function continueRun(runId: string): Promise<void> {
    if (active.has(runId)) return;
    const controller = new AbortController();
    const promise = withTenant(runId, (tenant) => continueScoped(runId, tenant, controller));
    active.set(runId, { controller, promise });
    try {
      await promise;
    } finally {
      if (active.get(runId)?.promise === promise) active.delete(runId);
    }
  }

  return {
    start(runId) {
      if (stopping) return;
      if (active.has(runId)) return;
      void continueRun(runId).catch((error: unknown) =>
        getLogger().error("workflow execution failed", error, { "workflow.run_id": runId }),
      );
    },
    continueRun,
    cancel(runId) {
      active.get(runId)?.controller.abort(new Error("Workflow cancellation requested"));
    },
    async stop() {
      stopping = true;
      for (const { controller } of active.values())
        controller.abort(new Error("Workflow engine stopping"));
      await Promise.allSettled([...active.values()].map(({ promise }) => promise));
    },
  };
}
