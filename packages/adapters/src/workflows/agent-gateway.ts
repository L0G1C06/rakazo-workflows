import type { JobPublisher } from "@rakazo/adapter-kit";
import { runJobKey } from "@rakazo/adapter-kit";
import type {
  AgentExecutionInput,
  AgentExecutionOutput,
  AgentTaskReference,
} from "@rakazo/contracts";
import {
  AgentExecutionInputSchema,
  AgentExecutionOutputSchema,
  FIRST_BOT_SPAWN_KEY,
  MessageBlock,
} from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { cancelRunsInTransaction, createRepos } from "@rakazo/db";
import { safeError } from "./engine-data.js";

export type AgentGateway = {
  start(input: AgentExecutionInput, signal?: AbortSignal): Promise<AgentExecutionOutput>;
  get(
    reference: AgentTaskReference,
    userId: string,
    responseFormat: "text" | "json",
  ): Promise<AgentExecutionOutput>;
  cancel(reference: AgentTaskReference, userId: string): Promise<boolean>;
  cancelAttempt(input: {
    spaceId: string;
    userId: string;
    workflowRunId: string;
    nodeId: string;
    attempt: number;
  }): Promise<boolean>;
};

export class AgentGatewayError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AgentGatewayError";
  }
}

const SENSITIVE_KEY =
  /(secret|token|password|credential|authorization|api[_-]?key|private[_-]?key)/i;

function redactInputs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactInputs);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      SENSITIVE_KEY.test(key) ? "[redacted]" : redactInputs(child),
    ]),
  );
}

function promptFor(input: AgentExecutionInput): string {
  const sections = [input.instructions.trim()];
  if (input.context.trim()) sections.push(`Additional context:\n${input.context.trim()}`);
  sections.push(`Workflow inputs (JSON):\n${JSON.stringify(redactInputs(input.inputs), null, 2)}`);
  if (input.responseFormat === "json")
    sections.push("Return only a valid JSON value. Do not wrap it in Markdown fences.");
  return sections.filter(Boolean).join("\n\n");
}

function statusOf(status: string): AgentExecutionOutput["status"] {
  switch (status) {
    case "queued":
    case "leased":
      return "QUEUED";
    case "running":
      return "RUNNING";
    case "waiting_input":
    case "waiting_takeover":
      return "WAITING_INPUT";
    case "completed":
      return "COMPLETED";
    case "cancelled":
      return "CANCELLED";
    default:
      return "FAILED";
  }
}

function responseText(blocks: unknown): string {
  const parsed = MessageBlock.array().safeParse(blocks);
  if (!parsed.success) return "";
  return parsed.data
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n")
    .slice(0, 128_000);
}

function referenceFrom(input: AgentExecutionInput, agentId: string, taskId: string, runId: string) {
  return {
    spaceId: input.spaceId,
    workflowRunId: input.workflowRunId,
    nodeId: input.nodeId,
    agentId,
    taskId,
    runId,
  } satisfies AgentTaskReference;
}

export function createRakazoAgentGateway(deps: {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "sendUserMessage" | "append">;
}): AgentGateway {
  const repos = createRepos(deps.prisma);

  async function findAgent(input: AgentExecutionInput) {
    const user = await deps.prisma.user.findUnique({
      where: { id: input.userId },
      select: { email: true, deactivatedAt: true },
    });
    if (!user || user.deactivatedAt) throw new Error("Workflow owner is no longer active");
    const actor = {
      userId: input.userId,
      spaceId: input.spaceId,
      email: user.email,
      isDeploymentOwner: false,
    };
    const bots = await repos.listBots(actor);
    const agent =
      input.kind === "chief"
        ? (bots.find((bot) => bot.spawnKey === FIRST_BOT_SPAWN_KEY) ??
          (bots.filter((bot) => bot.name.trim().toLocaleLowerCase() === "chief").length === 1
            ? bots.find((bot) => bot.name.trim().toLocaleLowerCase() === "chief")
            : undefined))
        : bots.find((bot) => bot.id === input.agentId);
    if (!agent)
      throw new Error(
        input.kind === "chief"
          ? "This Space does not have an accessible Rakazo Chief"
          : "The selected agent is missing or unavailable to this Space",
      );
    return { agent, actor };
  }

  async function threadFor(input: AgentExecutionInput, agentId: string) {
    const id = `workflow:${input.workflowRunId}:${input.nodeId}:${input.attempt}:${agentId}`;
    const thread = await deps.prisma.thread.upsert({
      where: { id },
      create: {
        id,
        spaceId: input.spaceId,
        userId: input.userId,
        helperBotId: agentId,
        memberUserId: input.userId,
      },
      update: {},
      select: { id: true, spaceId: true, userId: true, helperBotId: true, memberUserId: true },
    });
    if (
      thread.spaceId !== input.spaceId ||
      thread.userId !== input.userId ||
      thread.helperBotId !== agentId ||
      thread.memberUserId !== input.userId
    )
      throw new Error("Workflow agent conversation belongs to another execution context");
    return thread.id;
  }

  async function cancelRun(run: {
    id: string;
    taskId: string;
    userId: string;
    spaceId: string;
    threadId: string;
    botId: string;
    status: string;
  }) {
    if (!["queued", "leased", "running", "waiting_input", "waiting_takeover"].includes(run.status))
      return false;
    const cancelled = await deps.prisma.$transaction(async (tx) => {
      const current = await tx.run.findFirst({
        where: {
          id: run.id,
          taskId: run.taskId,
          botId: run.botId,
          spaceId: run.spaceId,
          userId: run.userId,
          status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
          task: { userId: run.userId },
        },
        select: {
          id: true,
          taskId: true,
          userId: true,
          spaceId: true,
          threadId: true,
          botId: true,
          status: true,
        },
      });
      if (!current) return null;
      const cancelledRuns = await cancelRunsInTransaction(tx, [current], new Date());
      return cancelledRuns[0] ?? null;
    });
    if (!cancelled) return false;
    await deps.jobs.cancel(runJobKey(cancelled.id)).catch(() => undefined);
    await deps.events.append({
      spaceId: cancelled.spaceId,
      threadId: cancelled.threadId,
      botId: cancelled.botId,
      runId: cancelled.id,
      type: "run.cancelled",
      payload: { reason: "Workflow execution cancelled" },
    });
    return true;
  }

  return {
    async start(rawInput, signal) {
      const input = AgentExecutionInputSchema.parse(rawInput);
      if (signal?.aborted) throw signal.reason ?? new Error("Workflow node was cancelled");
      const { agent } = await findAgent(input);
      const threadId = await threadFor(input, agent.id);
      // The deterministic nonce closes the create-vs-reference crash window. Rakazo's
      // sendUserMessage replays the same Task/Run when this executor resumes after a restart.
      const clientNonce = `workflow:${input.workflowRunId}:${input.nodeId}:${input.attempt}`;
      const prompt = promptFor(input);
      let sent: Awaited<ReturnType<typeof deps.events.sendUserMessage>>;
      try {
        sent = await deps.events.sendUserMessage({
          spaceId: input.spaceId,
          threadId,
          botId: agent.id,
          userId: input.userId,
          authorUserId: input.userId,
          blocks: [{ kind: "text", text: prompt }],
          prompt,
          trigger: "user",
          clientNonce,
          allowParallelRun: true,
        });
      } catch (error) {
        throw new AgentGatewayError(safeError(error), "TASK_CREATE_FAILED", true, { cause: error });
      }
      if (!sent.runId || !sent.taskId) throw new Error("Rakazo did not create an agent task");
      const reference = referenceFrom(input, agent.id, sent.taskId, sent.runId);
      if (signal?.aborted) {
        await cancelRun({
          id: sent.runId,
          taskId: sent.taskId,
          userId: input.userId,
          spaceId: input.spaceId,
          threadId,
          botId: agent.id,
          status: "queued",
        });
        throw signal.reason ?? new Error("Workflow node was cancelled");
      }
      await deps.jobs.enqueue({
        name: "run.continue",
        payload: { runId: sent.runId },
        replaceKey: runJobKey(sent.runId),
      });
      return AgentExecutionOutputSchema.parse({
        reference,
        agentName: agent.name,
        status: "QUEUED",
        durationMs: null,
        delegations: [],
      });
    },

    async get(reference, userId, format) {
      const run = await deps.prisma.run.findFirst({
        where: {
          id: reference.runId,
          taskId: reference.taskId,
          botId: reference.agentId,
          spaceId: reference.spaceId,
          userId,
          task: { userId },
        },
        select: {
          status: true,
          error: true,
          startedAt: true,
          completedAt: true,
          userId: true,
          threadId: true,
          bot: { select: { name: true } },
          task: { select: { userId: true } },
        },
      });
      if (!run || run.userId !== userId || run.userId !== run.task.userId)
        throw new Error("Rakazo task reference is missing or inaccessible");
      const status = statusOf(run.status);
      const finalMessage =
        status === "COMPLETED"
          ? await deps.prisma.message.findFirst({
              where: { runId: reference.runId, threadId: run.threadId, role: "bot" },
              orderBy: { seq: "desc" },
              select: { blocks: true },
            })
          : null;
      const text = status === "COMPLETED" ? responseText(finalMessage?.blocks) : undefined;
      let structuredResponse: unknown;
      let error: AgentExecutionOutput["error"];
      if (status === "FAILED")
        error = {
          code: "AGENT_FAILED",
          message: safeError(new Error(run.error ?? "Agent task failed")),
          retryable: true,
        };
      if (status === "COMPLETED" && format === "json") {
        try {
          structuredResponse = JSON.parse(text ?? "");
        } catch {
          error = {
            code: "INVALID_AGENT_RESPONSE",
            message: "The agent response is not valid JSON",
            retryable: false,
          };
        }
      }
      const children = await deps.prisma.run.findMany({
        where: { spaceId: reference.spaceId, delegatedFromRunId: reference.runId },
        select: { id: true, botId: true, status: true },
        orderBy: { createdAt: "asc" },
        take: 100,
      });
      return AgentExecutionOutputSchema.parse({
        reference,
        agentName: run.bot.name,
        status: error?.code === "INVALID_AGENT_RESPONSE" ? "FAILED" : status,
        ...(text !== undefined ? { responseText: text } : {}),
        ...(structuredResponse !== undefined ? { structuredResponse } : {}),
        durationMs:
          run.startedAt && run.completedAt
            ? run.completedAt.getTime() - run.startedAt.getTime()
            : null,
        delegations: children.map(({ id, botId, status: childStatus }) => ({
          runId: id,
          agentId: botId,
          status: childStatus,
        })),
        ...(error ? { error } : {}),
      });
    },

    async cancel(reference, userId) {
      const run = await deps.prisma.run.findFirst({
        where: {
          id: reference.runId,
          taskId: reference.taskId,
          botId: reference.agentId,
          spaceId: reference.spaceId,
          userId,
          task: { userId },
        },
        select: {
          id: true,
          taskId: true,
          userId: true,
          spaceId: true,
          threadId: true,
          botId: true,
          status: true,
        },
      });
      return run ? cancelRun(run) : false;
    },

    async cancelAttempt(input) {
      const run = await deps.prisma.run.findFirst({
        where: {
          spaceId: input.spaceId,
          userId: input.userId,
          clientNonce: `workflow:${input.workflowRunId}:${input.nodeId}:${input.attempt}`,
          task: { userId: input.userId },
        },
        select: {
          id: true,
          taskId: true,
          userId: true,
          spaceId: true,
          threadId: true,
          botId: true,
          status: true,
        },
      });
      return run ? cancelRun(run) : false;
    },
  };
}
