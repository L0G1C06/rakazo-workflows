import type { JobPublisher } from "@rakazo/adapter-kit";
import type { WorkflowDefinition, WorkflowNode } from "@rakazo/contracts";
import {
  WorkflowNodeExecutionSchema,
  workflowNodeDefaultTimeoutSeconds,
  workflowNodePorts,
} from "@rakazo/contracts";
import type { WorkflowNodeExecutorContext } from "@rakazo/core";
import { assertWorkflowNodeTransition, WorkflowRetryableError } from "@rakazo/core";
import type { HeldLease, Prisma, PrismaClient } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import { agentReference } from "./agent-executor.js";
import type { AgentGateway } from "./agent-gateway.js";
import { nodeRunInput } from "./engine-dag.js";
import {
  attemptHistory,
  ensureJsonObject,
  executionVariables,
  safeError,
  safeLogs,
  withAttempt,
} from "./engine-data.js";
import type { createWorkflowHumanInteractions } from "./engine-human-interactions.js";
import { humanNodeType } from "./engine-human-interactions.js";
import { workflowContinuationJob } from "./jobs.js";

type HumanInteractionRuntime = ReturnType<typeof createWorkflowHumanInteractions>;

function jsonObjectArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? [entry as Record<string, unknown>]
      : [],
  );
}

function timeoutForNode(node: WorkflowNode): number {
  const seconds =
    node.execution?.timeoutSeconds ??
    (node.type === "executor.http_request"
      ? node.config.timeoutSeconds
      : workflowNodeDefaultTimeoutSeconds(node.type));
  return Math.min(Math.max(seconds, 1), 300) * 1_000;
}

function maxAttemptsForNode(node: WorkflowNode): number {
  return Math.min(Math.max(node.execution?.maxAttempts ?? 1, 1), 5);
}

function retryDelayForNode(node: WorkflowNode): number {
  return Math.min(Math.max(node.execution?.retryDelaySeconds ?? 1, 0), 60) * 1_000;
}

type WorkflowNodeRuntimeDependencies = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  agentGateway?: AgentGateway;
};

export function createWorkflowNodeRuntime(
  deps: WorkflowNodeRuntimeDependencies,
  callbacks: {
    notify(spaceId: string): Promise<void>;
    isStopping(): boolean;
    humanInteractions: Pick<HumanInteractionRuntime, "pauseForHumanInteraction">;
    updateRunEvent(
      tx: Prisma.TransactionClient,
      input: {
        runId: string;
        spaceId: string;
        type: string;
        nodeId?: string;
        data?: Record<string, unknown>;
      },
    ): Promise<void>;
  },
) {
  const { notify, updateRunEvent, isStopping, humanInteractions } = callbacks;
  async function resumeAgentNodes(
    runId: string,
    spaceId: string,
    lease: HeldLease,
    definition: WorkflowDefinition,
    workflow: { userId: string },
  ) {
    if (!deps.agentGateway) return;
    const waiting = await deps.prisma.workflowNodeRun.findMany({
      where: { workflowRunId: runId, spaceId, status: "WAITING", agentRunId: { not: null } },
    });
    for (const nodeRun of waiting) {
      const node = definition.nodes.find(({ id }) => id === nodeRun.nodeId);
      const reference = agentReference(nodeRun.output);
      if (!node || !reference) continue;
      const history = attemptHistory(nodeRun.history, nodeRun.id);
      const attempt = history.at(-1);
      const deadline = attempt
        ? Date.parse(attempt.startedAt) + timeoutForNode(node)
        : (nodeRun.wakeAt?.getTime() ?? Date.now());
      const timedOut = Date.now() >= deadline;
      if (timedOut) await deps.agentGateway.cancel(reference, workflow.userId);
      const result = timedOut
        ? null
        : await deps.agentGateway.get(
            reference,
            workflow.userId,
            node.type === "agent.rakazo" ||
              node.type === "agent.rakazo_chief" ||
              node.type === "agent.specialized_bot"
              ? node.config.responseFormat
              : "text",
          );
      if (result && ["QUEUED", "RUNNING", "WAITING_INPUT"].includes(result.status)) {
        const oldOutput = nodeRun.output;
        const newOutput = ensureJsonObject(result, "Agent execution output");
        if (JSON.stringify(oldOutput) !== JSON.stringify(newOutput)) {
          await deps.prisma.$transaction(async (tx) => {
            await assertLeaseHeld(tx, lease);
            await tx.workflowNodeRun.update({
              where: { id: nodeRun.id },
              data: {
                output: newOutput as Prisma.InputJsonValue,
                history: attempt
                  ? withAttempt(history, attempt.attempt, { output: newOutput })
                  : history,
              },
            });
            await updateRunEvent(tx, {
              runId,
              spaceId,
              type: "node.agent_status",
              nodeId: nodeRun.nodeId,
              data: { status: result.status, taskId: reference.taskId, agentId: reference.agentId },
            });
          });
        }
        continue;
      }

      const failed = timedOut || result?.status !== "COMPLETED" || Boolean(result.error);
      const error = timedOut
        ? "Rakazo agent task exceeded its timeout"
        : (result?.error?.message ??
          (result?.status === "CANCELLED" ? "Rakazo agent task was cancelled" : undefined));
      const now = new Date();
      const durationMs = attempt ? now.getTime() - Date.parse(attempt.startedAt) : 0;
      const retryable = timedOut || Boolean(result?.error?.retryable);
      if (failed && result?.status === "FAILED")
        await deps.agentGateway.cancel(reference, workflow.userId);
      const retry =
        failed && retryable && Boolean(attempt) && attempt!.attempt < maxAttemptsForNode(node);
      const retryAt = retry ? new Date(now.getTime() + retryDelayForNode(node)) : undefined;
      const status = failed ? (retry ? "READY" : "FAILED") : "COMPLETED";
      const output = result ? ensureJsonObject(result, "Agent execution output") : nodeRun.output;
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        assertWorkflowNodeTransition("WAITING", status);
        await tx.workflowNodeRun.update({
          where: { id: nodeRun.id },
          data: {
            status,
            ...(output ? { output: output as Prisma.InputJsonValue } : {}),
            activePorts:
              status === "COMPLETED" ? workflowNodePorts(node).outputs.map(({ id }) => id) : [],
            agentRunId: retry ? null : nodeRun.agentRunId,
            agentTaskId: retry ? null : nodeRun.agentTaskId,
            error: failed ? (error ?? "Rakazo agent task failed") : null,
            completedAt: retry ? null : now,
            durationMs: retry ? null : durationMs,
            wakeAt: retryAt ?? null,
            ...(attempt
              ? {
                  history: withAttempt(history, attempt.attempt, {
                    status: failed ? "FAILED" : "COMPLETED",
                    ...(output ? { output } : {}),
                    ...(failed ? { error: error ?? "Rakazo agent task failed" } : { error: null }),
                    logs: failed
                      ? [{ level: "error", message: error ?? "Rakazo agent task failed" }]
                      : [{ level: "info", message: "Rakazo agent task completed" }],
                    completedAt: now.toISOString(),
                    durationMs,
                  }),
                }
              : {}),
          },
        });
        await updateRunEvent(tx, {
          runId,
          spaceId,
          type: retry ? "node.retry_scheduled" : failed ? "node.failed" : "node.completed",
          nodeId: nodeRun.nodeId,
          data: {
            ...(failed ? { error: error ?? "Rakazo agent task failed" } : {}),
            ...(retryAt ? { retryAt: retryAt.toISOString() } : {}),
            taskId: reference.taskId,
            agentId: reference.agentId,
          },
        });
        if (retryAt) {
          await tx.workflowRun.updateMany({
            where: { id: runId, spaceId },
            data: { wakeAt: retryAt },
          });
          await deps.jobs.enqueueIn(tx, workflowContinuationJob(runId, retryAt));
        }
      });
      await notify(spaceId);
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
      agentRunId?: string;
      agentTaskId?: string;
      logs?: { level: "info" | "warning" | "error"; message: string }[];
    }>,
    workflow: {
      id: string;
      runId: string;
      version: number;
      triggerSource: string;
      spaceId: string;
      userId: string;
    },
    runSignal: AbortSignal,
  ): Promise<"completed" | "waiting" | "retry" | "failed"> {
    if (runSignal.aborted) return "failed";
    let prepared: ReturnType<typeof nodeRunInput>;
    let input: Record<string, unknown>;
    try {
      prepared = nodeRunInput(node, definition, runInput, nodeRuns);
      input = ensureJsonObject(prepared.input, "Node input");
      if (node.type.startsWith("agent.")) {
        const reviews = await deps.prisma.workflowHumanInteraction.findMany({
          where: {
            workflowRunId: runId,
            spaceId,
            type: "review",
            status: "RESPONDED",
            reviewAgentNodeId: node.id,
          },
          orderBy: { iteration: "asc" },
        });
        const feedback = reviews.flatMap((review) => {
          const response = jsonObjectArray(review.responses).at(-1);
          if (!response || typeof response !== "object" || Array.isArray(response)) return [];
          const value = response as Record<string, unknown>;
          const decision = value.decision;
          if (decision !== "changes" && decision !== "request_changes") return [];
          const comment = typeof value.comment === "string" ? value.comment : "";
          prepared!.predecessorOutputs.set(review.nodeId, {
            decision: "changes",
            comment,
            iteration: review.iteration,
          });
          return [{ iteration: review.iteration, comment }];
        });
        if (feedback.length)
          input = ensureJsonObject({ ...input, reviewFeedback: feedback }, "Node input");
      }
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
      const interruptedAgentAttempt =
        node.type.startsWith("agent.") && history.at(-1)?.status === "RUNNING"
          ? history.at(-1)
          : undefined;
      const attempt = interruptedAgentAttempt?.attempt ?? history.length + 1;
      const now = new Date();
      const attemptRecord = {
        attempt,
        status: "RUNNING" as const,
        input,
        output: null,
        error: null,
        logs: [],
        startedAt: now.toISOString(),
        completedAt: null,
        durationMs: null,
      };
      const newHistory = WorkflowNodeExecutionSchema.shape.attemptRecords.parse(
        interruptedAgentAttempt
          ? history.map((record) => (record.attempt === attempt ? attemptRecord : record))
          : [...history, attemptRecord],
      );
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
    if (humanNodeType(node)) {
      await humanInteractions.pauseForHumanInteraction(
        runId,
        spaceId,
        lease,
        node,
        definition,
        prepared,
        workflow,
        start,
      );
      return "waiting";
    }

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
        predecessorNodes: new Map(
          [...prepared.predecessorOutputs.keys()].flatMap((nodeId) => {
            const source = definition.nodes.find((candidate) => candidate.id === nodeId);
            return source ? [[nodeId, source] as const] : [];
          }),
        ),
        triggerNode: definition.nodes.find(
          (candidate) => candidate.type === `trigger.${workflow.triggerSource}`,
        ),
        workflow,
        attempt: start.attempt,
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
              ...(result.agentRunId ? { agentRunId: result.agentRunId } : {}),
              ...(result.agentTaskId ? { agentTaskId: result.agentTaskId } : {}),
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
          await deps.jobs.enqueueIn(tx, workflowContinuationJob(runId, wakeAt));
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
      if (isStopping() && runSignal.aborted) throw error;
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
          await deps.jobs.enqueueIn(tx, workflowContinuationJob(runId, wakeAt));
        }
      });
      return cancelling ? "failed" : retryable ? "retry" : "failed";
    } finally {
      if (timer) clearTimeout(timer);
      if (abortHandler) signal.removeEventListener("abort", abortHandler);
    }
  }
  return { resumeAgentNodes, executeNode };
}
