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
import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { cancelRunsInTransaction, createRepos } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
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

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let output = "";
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes)
      return bytes + Buffer.byteLength("…", "utf8") <= maxBytes ? `${output}…` : output;
    output += character;
    bytes += size;
  }
  return output;
}

function responseText(blocks: unknown): string {
  const parsed = MessageBlock.array().safeParse(blocks);
  if (!parsed.success) return "";
  return truncateUtf8(
    parsed.data.flatMap((block) => (block.kind === "text" ? [block.text] : [])).join("\n"),
    120_000,
  );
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
    const cancelled = await deps.prisma.$transaction(async (tx) => {
      const children = await tx.run.findMany({
        where: {
          delegatedFromRunId: run.id,
          spaceId: run.spaceId,
          userId: run.userId,
          trigger: BACKGROUND_HELPER_TRIGGER,
          task: { userId: run.userId },
        },
        select: { id: true },
        take: 100,
      });
      const resultRuns = children.length
        ? await tx.run.findMany({
            where: {
              delegatedFromRunId: { in: children.map(({ id }) => id) },
              spaceId: run.spaceId,
              userId: run.userId,
              trigger: HELPER_RESULT_TRIGGER,
              task: { userId: run.userId },
            },
            select: { id: true },
            take: 100,
          })
        : [];
      const current = await tx.run.findMany({
        where: {
          id: { in: [run.id, ...children.map(({ id }) => id), ...resultRuns.map(({ id }) => id)] },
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
      return cancelRunsInTransaction(tx, current, new Date());
    });
    await Promise.all(
      cancelled.map(async (cancelledRun) => {
        await bestEffort("cancel agent run job", deps.jobs.cancel(runJobKey(cancelledRun.id)));
        await deps.events.append({
          spaceId: cancelledRun.spaceId,
          threadId: cancelledRun.threadId,
          botId: cancelledRun.botId,
          runId: cancelledRun.id,
          type: "run.cancelled",
          payload: { reason: "Workflow execution cancelled" },
        });
      }),
    );
    return cancelled.length > 0;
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
      let status = statusOf(run.status);
      const finalMessage =
        status === "COMPLETED"
          ? await deps.prisma.message.findFirst({
              where: { runId: reference.runId, threadId: run.threadId, role: "bot" },
              orderBy: { seq: "desc" },
              select: { blocks: true },
            })
          : null;
      let text = status === "COMPLETED" ? responseText(finalMessage?.blocks) : undefined;
      let error: AgentExecutionOutput["error"];
      if (status === "FAILED")
        error = {
          code: "AGENT_FAILED",
          message: safeError(new Error(run.error ?? "Agent task failed")),
          retryable: true,
        };
      const children = await deps.prisma.run.findMany({
        where: {
          spaceId: reference.spaceId,
          userId,
          delegatedFromRunId: reference.runId,
          trigger: BACKGROUND_HELPER_TRIGGER,
        },
        select: {
          id: true,
          taskId: true,
          botId: true,
          threadId: true,
          sourceMessageId: true,
          status: true,
          error: true,
          startedAt: true,
          completedAt: true,
          botOutcomeReturnedAt: true,
          createdAt: true,
          bot: { select: { name: true } },
          sourceMessage: { select: { blocks: true } },
        },
        orderBy: { createdAt: "asc" },
        take: 100,
      });
      const resultRuns = children.length
        ? await deps.prisma.run.findMany({
            where: {
              spaceId: reference.spaceId,
              userId,
              botId: reference.agentId,
              threadId: run.threadId,
              delegatedFromRunId: { in: children.map(({ id }) => id) },
              trigger: HELPER_RESULT_TRIGGER,
            },
            select: { id: true, status: true, error: true, createdAt: true, completedAt: true },
            orderBy: { createdAt: "asc" },
            take: 100,
          })
        : [];
      let consolidatedRunId: string | undefined;
      let completedAt = run.completedAt;
      if (status === "COMPLETED" && children.length) {
        const returned = children.every((child) => child.botOutcomeReturnedAt !== null);
        if (!returned) {
          status = "RUNNING";
          text = undefined;
        } else if (resultRuns.length < children.length) {
          status = "FAILED";
          text = undefined;
          error = {
            code: "DELEGATION_RESULT_MISSING",
            message: "A delegated agent finished without a persisted result for the Chief",
            retryable: true,
          };
        } else if (
          resultRuns.some((item) => !["completed", "failed", "cancelled"].includes(item.status))
        ) {
          status = "RUNNING";
          text = undefined;
        } else {
          const latest = resultRuns.at(-1);
          if (latest?.status !== "completed") {
            status = "FAILED";
            text = undefined;
            error = {
              code: "DELEGATION_FAILED",
              message: "One or more delegated agents did not return a consolidated result",
              retryable: true,
            };
          } else {
            completedAt = latest.completedAt ?? completedAt;
            const consolidated = await deps.prisma.message.findFirst({
              where: { runId: latest.id, threadId: run.threadId, role: "bot" },
              orderBy: { seq: "desc" },
              select: { blocks: true },
            });
            text = responseText(consolidated?.blocks);
            consolidatedRunId = latest.id;
            if (!text) {
              status = "FAILED";
              error = {
                code: "MISSING_CONSOLIDATED_RESPONSE",
                message: "The Chief completed without a written consolidated response",
                retryable: true,
              };
            }
          }
        }
      }
      const delegationDetails = await Promise.all(
        children.map(async (child) => {
          const card = MessageBlock.array().safeParse(child.sourceMessage?.blocks);
          const task = card.success
            ? card.data.find((block) => block.kind === "subagent")?.task
            : undefined;
          const final =
            child.status === "completed"
              ? await deps.prisma.message.findFirst({
                  where: { runId: child.id, threadId: child.threadId, role: "bot" },
                  orderBy: { seq: "desc" },
                  select: { blocks: true },
                })
              : null;
          return {
            runId: child.id,
            agentId: child.botId,
            agentName: child.bot.name,
            status: child.status,
            taskId: child.taskId,
            ...(task ? { task } : {}),
            ...(final ? { responseText: responseText(final.blocks) } : {}),
            durationMs:
              child.startedAt && child.completedAt
                ? child.completedAt.getTime() - child.startedAt.getTime()
                : null,
            ...(child.status !== "completed"
              ? {
                  error: {
                    code: "AGENT_FAILED",
                    message: safeError(new Error(child.error ?? `Agent task ${child.status}`)),
                    retryable: true,
                  },
                }
              : {}),
          };
        }),
      );
      // Keep the complete node output inside the workflow's 128 KB persisted-data limit while
      // retaining a useful excerpt for each delegate. The Chief's final response gets the larger
      // share because it is what the workflow presents to its downstream nodes.
      let delegationBudget = children.length ? (format === "json" ? 12_000 : 16_000) : 0;
      let taskBudget = children.length ? 4_000 : 0;
      let errorBudget = children.length ? 4_000 : 0;
      const delegations = delegationDetails.map((delegation) => {
        const responseText = delegation.responseText
          ? truncateUtf8(delegation.responseText, Math.min(12_000, delegationBudget))
          : undefined;
        const task = delegation.task
          ? truncateUtf8(delegation.task, Math.min(2_000, taskBudget))
          : undefined;
        const errorMessage = delegation.error?.message
          ? truncateUtf8(delegation.error.message, Math.min(2_000, errorBudget))
          : undefined;
        if (responseText) delegationBudget -= Buffer.byteLength(responseText, "utf8");
        if (task) taskBudget -= Buffer.byteLength(task, "utf8");
        if (errorMessage) errorBudget -= Buffer.byteLength(errorMessage, "utf8");
        return {
          ...delegation,
          ...(responseText ? { responseText } : { responseText: undefined }),
          ...(task ? { task } : { task: undefined }),
          ...(delegation.error
            ? { error: { ...delegation.error, message: errorMessage || "Agent task failed" } }
            : {}),
        };
      });
      const responseLimit = children.length
        ? format === "json"
          ? 16_000
          : 24_000
        : format === "json"
          ? 48_000
          : 100_000;
      if (text && Buffer.byteLength(text, "utf8") > responseLimit) {
        status = "FAILED";
        text = undefined;
        error = {
          code: "AGENT_RESPONSE_TOO_LARGE",
          message: "The Chief's response exceeded the workflow output limit",
          retryable: false,
        };
      } else if (text) {
        text = truncateUtf8(text, responseLimit);
      }
      let structuredResponse: unknown;
      if (status === "COMPLETED" && format === "json") {
        try {
          structuredResponse = JSON.parse(text ?? "");
        } catch {
          error = {
            code: "INVALID_AGENT_RESPONSE",
            message: "The agent response is not valid JSON",
            retryable: false,
          };
          status = "FAILED";
        }
      }
      return AgentExecutionOutputSchema.parse({
        reference,
        agentName: run.bot.name,
        status,
        ...(text !== undefined ? { responseText: text } : {}),
        ...(structuredResponse !== undefined ? { structuredResponse } : {}),
        durationMs:
          run.startedAt && completedAt ? completedAt.getTime() - run.startedAt.getTime() : null,
        ...(consolidatedRunId ? { consolidatedRunId } : {}),
        delegations,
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
