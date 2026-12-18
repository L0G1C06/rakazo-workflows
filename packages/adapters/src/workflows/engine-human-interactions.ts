import type { JobPublisher } from "@rakazo/adapter-kit";
import type { WorkflowDefinition, WorkflowNode } from "@rakazo/contracts";
import { assertWorkflowNodeTransition } from "@rakazo/core";
import type { HeldLease, Prisma, PrismaClient } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import type { nodeRunInput } from "./engine-dag.js";
import { attemptHistory, ensureJsonObject, withAttempt } from "./engine-data.js";
import { workflowContinuationJob } from "./jobs.js";

function nearestAgentAncestor(definition: WorkflowDefinition, nodeId: string): string | null {
  const byId = new Map(definition.nodes.map((node) => [node.id, node]));
  const parents = new Map<string, string[]>();
  for (const edge of definition.edges)
    parents.set(edge.target, [...(parents.get(edge.target) ?? []), edge.source]);
  const visited = new Set([nodeId]);
  let frontier = [nodeId];
  while (frontier.length) {
    const next: string[] = [];
    const agents: string[] = [];
    for (const current of frontier) {
      for (const parentId of parents.get(current) ?? []) {
        if (visited.has(parentId)) continue;
        visited.add(parentId);
        const parent = byId.get(parentId);
        if (parent?.type.startsWith("agent.")) agents.push(parentId);
        else next.push(parentId);
      }
    }
    if (agents.length) return agents.at(-1)!;
    frontier = next;
  }
  return null;
}

export function humanNodeType(node: WorkflowNode): "approval" | "review" | "user_input" | null {
  if (node.type === "human.approval") return "approval";
  if (node.type === "human.review") return "review";
  if (node.type === "human.user_input") return "user_input";
  return null;
}

function jsonObjectArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? [entry as Record<string, unknown>]
      : [],
  );
}

type HumanInteractionDependencies = {
  prisma: PrismaClient;
  jobs: JobPublisher;
};

type HumanInteractionCallbacks = {
  notify(spaceId: string): Promise<void>;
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
};

export function createWorkflowHumanInteractions(
  deps: HumanInteractionDependencies,
  { notify, updateRunEvent }: HumanInteractionCallbacks,
) {
  async function closeOpenHumanInteractions(
    tx: Prisma.TransactionClient,

    runId: string,

    spaceId: string,

    reason: "run_cancelled" | "run_failed",
  ) {
    const pending = await tx.workflowHumanInteraction.findMany({
      where: {
        workflowRunId: runId,

        spaceId,

        status: { in: ["PENDING", "AWAITING_RESPONSE"] },
      },
    });

    const now = new Date();

    for (const interaction of pending) {
      await tx.workflowHumanInteraction.update({
        where: { id: interaction.id },

        data: {
          status: "CANCELLED",

          completedAt: now,

          history: [
            ...jsonObjectArray(interaction.history),

            { type: reason, createdAt: now.toISOString() },
          ] as Prisma.InputJsonValue,
        },
      });

      await updateRunEvent(tx, {
        runId,

        spaceId,

        type: "human.cancelled",

        nodeId: interaction.nodeId,

        data: { interactionId: interaction.id, interactionType: interaction.type, reason },
      });
    }
  }

  async function pauseForHumanInteraction(
    runId: string,

    spaceId: string,

    lease: HeldLease,

    node: WorkflowNode,

    definition: WorkflowDefinition,

    prepared: ReturnType<typeof nodeRunInput>,

    workflow: { userId: string },

    start: { id: string; attempt: number; history: unknown; startedAt: Date },
  ) {
    const type = humanNodeType(node);

    if (!type) return false;

    if (
      node.type !== "human.approval" &&
      node.type !== "human.review" &&
      node.type !== "human.user_input"
    )
      return false;

    const now = new Date();

    const context = ensureJsonObject(
      {
        previousResults: [...prepared.predecessorOutputs.entries()].map(([nodeId, output]) => {
          const source = definition.nodes.find((candidate) => candidate.id === nodeId);

          return { name: source?.name || source?.type || "Previous step", output };
        }),

        ...(node.type === "human.approval" || node.type === "human.review"
          ? node.config.context
            ? { additionalContext: node.config.context }
            : {}
          : {}),
      },

      "Human interaction context",
    );

    const title = node.config.title;

    const timeoutSeconds = node.config.timeoutSeconds;

    const expiresAt = timeoutSeconds ? new Date(now.getTime() + timeoutSeconds * 1_000) : null;

    let interactionId = "";

    await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);

      const previous = await tx.workflowHumanInteraction.aggregate({
        where: { workflowRunId: runId, nodeId: node.id, spaceId },

        _max: { iteration: true },
      });

      const iteration = (previous._max.iteration ?? 0) + 1;

      const reviewAgentNodeId =
        node.type === "human.review" ? nearestAgentAncestor(definition, node.id) : null;

      const reviewAgent = reviewAgentNodeId
        ? await tx.workflowNodeRun.findFirst({
            where: { workflowRunId: runId, spaceId, nodeId: reviewAgentNodeId },

            select: { id: true, history: true },
          })
        : null;

      const reviewAgentAttempt = reviewAgent
        ? attemptHistory(reviewAgent.history, reviewAgent.id).length
        : null;

      const requiredApprovals = node.type === "human.approval" ? node.config.requiredApprovals : 1;

      const created = await tx.workflowHumanInteraction.create({
        data: {
          spaceId,

          workflowRunId: runId,

          nodeId: node.id,

          iteration,

          type,

          status: "AWAITING_RESPONSE",

          title,

          description:
            node.type === "human.approval"
              ? node.config.message
              : node.type === "human.user_input"
                ? node.config.description || node.config.prompt || ""
                : node.config.instructions,

          instructions: node.config.instructions,

          criteria: node.type === "human.approval" ? node.config.criteria : "",

          context: context as Prisma.InputJsonValue,

          fields:
            node.type === "human.user_input" ? (node.config.fields as Prisma.InputJsonValue) : [],

          requiredApprovals,

          approverPolicy:
            node.type === "human.approval" ? node.config.approverPolicy : "space_members",

          history: [
            {
              type: "requested",

              userId: workflow.userId,

              ...(reviewAgentAttempt !== null ? { agentAttempt: reviewAgentAttempt } : {}),

              createdAt: now.toISOString(),
            },
          ],

          requestedByUserId: workflow.userId,

          ...(reviewAgentNodeId ? { reviewAgentNodeId } : {}),

          expiresAt,
        },
      });

      interactionId = created.id;

      assertWorkflowNodeTransition("RUNNING", "WAITING");

      await tx.workflowNodeRun.update({
        where: { id: start.id },

        data: {
          status: "WAITING",

          output: { interactionId, type, iteration } as Prisma.InputJsonValue,

          activePorts: [],

          wakeAt: expiresAt,

          history: withAttempt(attemptHistory(start.history, start.id), start.attempt, {
            status: "WAITING",

            output: { interactionId, type, iteration },

            logs: [{ level: "info", message: "Waiting for a human response" }],
          }),
        },
      });

      await updateRunEvent(tx, {
        runId,

        spaceId,

        type: "human.requested",

        nodeId: node.id,

        data: {
          interactionId,

          interactionType: type,

          iteration,

          ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
        },
      });

      const current = await tx.workflowRun.findFirst({
        where: { id: runId, spaceId },

        select: { wakeAt: true },
      });

      const wakeAt =
        expiresAt && current?.wakeAt && current.wakeAt < expiresAt
          ? current.wakeAt
          : (expiresAt ?? current?.wakeAt ?? null);

      await tx.workflowRun.updateMany({ where: { id: runId, spaceId }, data: { wakeAt } });

      if (expiresAt)
        await deps.jobs.enqueueIn(tx, workflowContinuationJob(runId, wakeAt ?? expiresAt));
    });

    await notify(spaceId);

    return Boolean(interactionId);
  }

  return { closeOpenHumanInteractions, pauseForHumanInteraction };
}
