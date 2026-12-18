import type { JobPublisher } from "@rakazo/adapter-kit";
import type { WorkflowDefinition } from "@rakazo/contracts";
import { WorkflowDefinitionSchema } from "@rakazo/contracts";
import type { WorkflowExecutorOverrides } from "@rakazo/core";
import {
  assertWorkflowNodeTransition,
  assertWorkflowRunTransition,
  createWorkflowNodeExecutorRegistry,
  validateWorkflowDefinition,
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
import { bestEffort, getLogger } from "@rakazo/logging";
import { agentReference, createRakazoAgentExecutors } from "./agent-executor.js";
import type { AgentGateway } from "./agent-gateway.js";
import { availableNodes, TERMINAL_NODE_STATES } from "./engine-dag.js";
import {
  attemptHistory,
  ensureJsonObject,
  runInputFromStorage,
  safeError,
  withAttempt,
} from "./engine-data.js";
import { createWorkflowHumanInteractions } from "./engine-human-interactions.js";
import { createHumanInteractionResolver } from "./engine-human-resolution.js";
import { createWorkflowNodeRuntime } from "./engine-node-runtime.js";
import { executeWorkflowHttpRequest } from "./http-request.js";
import { workflowContinuationJob } from "./jobs.js";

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

function activeRunDurationMs(
  input: {
    startedAt: Date | null;
    pausedDurationMs: number;
    humanWaitStartedAt?: Date | null;
  },
  now = Date.now(),
) {
  if (!input.startedAt) return 0;
  const currentHumanWait = input.humanWaitStartedAt ? now - input.humanWaitStartedAt.getTime() : 0;
  return Math.max(0, now - input.startedAt.getTime() - input.pausedDurationMs - currentHumanWait);
}

export function createWorkflowEngine(deps: {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  executors?: WorkflowExecutorOverrides;
  agentGateway?: AgentGateway;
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

  const humanInteractions = createWorkflowHumanInteractions(deps, { notify, updateRunEvent });
  const resolveHumanInteractions = createHumanInteractionResolver(deps, updateRunEvent);
  const nodeRuntime = createWorkflowNodeRuntime(deps, {
    notify,
    updateRunEvent,
    isStopping: () => stopping,
    humanInteractions,
  });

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
              select: {
                cancellationRequestedAt: true,
                status: true,
                startedAt: true,
                pausedDurationMs: true,
                humanWaitStartedAt: true,
              },
            });
            if (!state || TERMINAL_RUN_STATES.has(state.status)) return false;
            if (state.cancellationRequestedAt && !controller.signal.aborted)
              controller.abort(new Error("Workflow cancellation requested"));
            if (
              state.status !== "WAITING_HUMAN" &&
              activeRunDurationMs(state) > MAX_RUN_DURATION_MS &&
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
              await deps.jobs.enqueueIn(tx, workflowContinuationJob(runId, backupAt));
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
              select: {
                cancellationRequestedAt: true,
                status: true,
                startedAt: true,
                pausedDurationMs: true,
                humanWaitStartedAt: true,
              },
            });
            if (!state || TERMINAL_RUN_STATES.has(state.status)) return;
            if (state.cancellationRequestedAt && state.status === "RUNNING")
              await settleRun(runId, tenant.spaceId, lease, "CANCELLED", "Execution cancelled");
            else if (state.status === "RUNNING" && activeRunDurationMs(state) > MAX_RUN_DURATION_MS)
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
                await deps.jobs.enqueueIn(tx, workflowContinuationJob(runId, wakeAt));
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
          await deps.jobs.enqueueIn(tx, workflowContinuationJob(runId, wakeAt));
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

      // Completion signals can arrive before the timeout or wait deadline. Recheck the
      // scheduler now; unfinished waits will persist their next deadline again below.
      const interrupted = run.nodeRuns.find((nodeRun) => nodeRun.status === "RUNNING");
      if (interrupted) {
        if (interrupted.nodeType.startsWith("agent.") && deps.agentGateway) {
          assertWorkflowNodeTransition("RUNNING", "READY");
          await tx.workflowNodeRun.update({
            where: { id: interrupted.id },
            data: { status: "READY", agentRunId: null, agentTaskId: null, wakeAt: null },
          });
          await updateRunEvent(tx, {
            runId,
            spaceId: tenant.spaceId,
            type: "node.recovered",
            nodeId: interrupted.nodeId,
            data: { idempotency: "rakazo-thread-message-nonce" },
          });
          return "recover-agent" as const;
        }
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
            durationMs: activeRunDurationMs(run, now.getTime()),
            humanWaitStartedAt: null,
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
        await humanInteractions.closeOpenHumanInteractions(tx, runId, tenant.spaceId, "run_failed");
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
          data: {
            status: "CANCELLED",
            completedAt: now,
            durationMs: activeRunDurationMs(run, now.getTime()),
            humanWaitStartedAt: null,
          },
        });
        await tx.workflowNodeRun.updateMany({
          where: {
            workflowRunId: runId,
            spaceId: tenant.spaceId,
            status: { in: ["PENDING", "READY", "WAITING"] },
          },
          data: { status: "CANCELLED", completedAt: now },
        });
        await humanInteractions.closeOpenHumanInteractions(
          tx,
          runId,
          tenant.spaceId,
          "run_cancelled",
        );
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
            durationMs: activeRunDurationMs(run, now.getTime()),
            humanWaitStartedAt: null,
          },
        });
        await updateRunEvent(tx, {
          runId,
          spaceId: tenant.spaceId,
          type: "run.failed",
          data: { error: failure },
        });
        await humanInteractions.closeOpenHumanInteractions(tx, runId, tenant.spaceId, "run_failed");
        await deps.jobs.cancelIn(tx, `workflow:${runId}`);
        return null;
      }

      const now = new Date();
      const wasQueued = run.status === "QUEUED";
      const wasWaitingForHuman = run.status === "WAITING_HUMAN";
      const pausedDurationMs =
        run.pausedDurationMs +
        (wasWaitingForHuman && run.humanWaitStartedAt
          ? Math.max(0, now.getTime() - run.humanWaitStartedAt.getTime())
          : 0);
      assertWorkflowRunTransition(run.status, "RUNNING");
      await tx.workflowRun.update({
        where: { id: runId },
        data: {
          status: "RUNNING",
          startedAt: run.startedAt ?? now,
          wakeAt: null,
          pausedDurationMs,
          humanWaitStartedAt: null,
        },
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
          spaceId: tenant.spaceId,
          userId: tenant.userId,
        },
      };
    });
    if (claimed === "recover-agent") return runUnderLease(runId, tenant, lease, runSignal);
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
        where: {
          workflowRunId: runId,
          spaceId,
          nodeType: "logic.wait",
          status: "WAITING",
          wakeAt: { lte: now },
        },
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
    workflow: {
      id: string;
      runId: string;
      version: number;
      triggerSource: string;
      spaceId: string;
      userId: string;
    },
    signal: AbortSignal,
  ) {
    const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
    const registry = createWorkflowNodeExecutorRegistry({
      "executor.http_request": (context) => executeWorkflowHttpRequest(context),
      ...(deps.agentGateway ? createRakazoAgentExecutors(deps.agentGateway) : {}),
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
      await nodeRuntime.resumeAgentNodes(runId, spaceId, lease, definition, workflow);
      await resolveHumanInteractions(runId, spaceId, lease, definition);
      const state = (await loadState(runId, spaceId))!;
      if (state.nodeRuns.some((nodeRun) => nodeRun.status === "FAILED")) {
        await settleRun(runId, spaceId, lease, "FAILED", "One or more workflow nodes failed");
        return;
      }
      const candidates = availableNodes(definition, state.nodeRuns, new Date());
      await markSkipped(runId, spaceId, lease, candidates.skipped);
      if (candidates.ready.length) {
        const batch = candidates.ready.slice(0, NODE_CONCURRENCY);
        const outcomes = await Promise.all(
          batch.map((nodeId) => {
            const node = nodes.get(nodeId)!;
            return nodeRuntime.executeNode(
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
      const pendingInteractions = await deps.prisma.workflowHumanInteraction.findMany({
        where: { workflowRunId: runId, spaceId, status: "AWAITING_RESPONSE" },
        select: { expiresAt: true },
      });
      if (pendingInteractions.length) {
        const deadlines = [
          ...after.nodeRuns.flatMap((nodeRun) =>
            nodeRun.wakeAt && nodeRun.wakeAt > new Date() ? [nodeRun.wakeAt] : [],
          ),
          ...pendingInteractions.flatMap((interaction) =>
            interaction.expiresAt && interaction.expiresAt > new Date()
              ? [interaction.expiresAt]
              : [],
          ),
        ];
        const wakeAt = deadlines.sort((left, right) => left.getTime() - right.getTime())[0] ?? null;
        await deps.prisma.$transaction(async (tx) => {
          await assertLeaseHeld(tx, lease);
          const current = await tx.workflowRun.findFirst({
            where: { id: runId, spaceId },
            select: { status: true },
          });
          if (current?.status === "RUNNING") {
            assertWorkflowRunTransition("RUNNING", "WAITING_HUMAN");
            await tx.workflowRun.updateMany({
              where: { id: runId, spaceId, status: "RUNNING" },
              data: {
                status: "WAITING_HUMAN",
                wakeAt,
                humanWaitStartedAt: new Date(),
              },
            });
            await updateRunEvent(tx, { runId, spaceId, type: "run.waiting_human" });
          } else {
            await tx.workflowRun.updateMany({ where: { id: runId, spaceId }, data: { wakeAt } });
          }
          if (wakeAt) await deps.jobs.enqueueIn(tx, workflowContinuationJob(runId, wakeAt));
          else await deps.jobs.cancelIn(tx, `workflow:${runId}`);
        });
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
          await deps.jobs.enqueueIn(tx, workflowContinuationJob(runId, wakeAt));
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

  async function settleRun(
    runId: string,
    spaceId: string,
    lease: HeldLease,
    status: "COMPLETED" | "FAILED" | "CANCELLED",
    error: string | null,
    output: Record<string, unknown> = {},
  ) {
    if (status !== "COMPLETED" && deps.agentGateway) {
      const owner = await deps.prisma.workflowRun.findFirst({
        where: { id: runId, spaceId },
        select: { triggeredByUserId: true },
      });
      const waitingAgents = await deps.prisma.workflowNodeRun.findMany({
        where: {
          workflowRunId: runId,
          spaceId,
          nodeType: { startsWith: "agent." },
          status: { in: ["WAITING", "RUNNING"] },
        },
      });
      for (const nodeRun of waitingAgents) {
        const reference = agentReference(nodeRun.output);
        if (!owner) continue;
        if (reference)
          await bestEffort(
            "cancel workflow agent task",
            deps.agentGateway.cancel(reference, owner.triggeredByUserId),
          );
        else if (nodeRun.status === "RUNNING") {
          const history = attemptHistory(nodeRun.history, nodeRun.id);
          const attempt = history.at(-1)?.attempt;
          if (attempt)
            await bestEffort(
              "cancel workflow agent attempt",
              deps.agentGateway.cancelAttempt({
                spaceId,
                userId: owner.triggeredByUserId,
                workflowRunId: runId,
                nodeId: nodeRun.nodeId,
                attempt,
              }),
            );
        }
      }
    }
    await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      const now = new Date();
      const current = await tx.workflowRun.findFirst({
        where: { id: runId, spaceId },
        select: { startedAt: true, status: true, pausedDurationMs: true },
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
          durationMs: activeRunDurationMs(current, now.getTime()),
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
      if (status !== "COMPLETED")
        await humanInteractions.closeOpenHumanInteractions(
          tx,
          runId,
          spaceId,
          status === "CANCELLED" ? "run_cancelled" : "run_failed",
        );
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
