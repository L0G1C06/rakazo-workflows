import type { JobPublisher } from "@rakazo/adapter-kit";
import type { WorkflowDefinition } from "@rakazo/contracts";
import { WorkflowNodeExecutionSchema } from "@rakazo/contracts";
import { assertWorkflowNodeTransition } from "@rakazo/core";
import type { HeldLease, Prisma, PrismaClient } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import { attemptHistory, withAttempt } from "./engine-data.js";
import { workflowContinuationJob } from "./jobs.js";

function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function jsonObjectArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? [entry as Record<string, unknown>]
      : [],
  );
}

export function createHumanInteractionResolver(
  deps: { prisma: PrismaClient; jobs: JobPublisher },
  updateRunEvent: (
    tx: Prisma.TransactionClient,
    input: {
      runId: string;
      spaceId: string;
      type: string;
      nodeId?: string;
      data?: Record<string, unknown>;
    },
  ) => Promise<void>,
) {
  async function resolveHumanInteractions(
    runId: string,

    spaceId: string,

    lease: HeldLease,

    definition: WorkflowDefinition,
  ) {
    const now = new Date();

    await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);

      const expired = await tx.workflowHumanInteraction.findMany({
        where: {
          workflowRunId: runId,

          spaceId,

          status: "AWAITING_RESPONSE",

          expiresAt: { lte: now },
        },
      });

      for (const interaction of expired) {
        const audit = Array.isArray(interaction.history) ? interaction.history : [];

        await tx.workflowHumanInteraction.update({
          where: { id: interaction.id },

          data: {
            status: "EXPIRED",

            completedAt: now,

            history: [
              ...audit,

              { type: "expired", createdAt: now.toISOString() },
            ] as Prisma.InputJsonValue,
          },
        });

        const nodeRun = await tx.workflowNodeRun.findFirst({
          where: { workflowRunId: runId, spaceId, nodeId: interaction.nodeId },
        });

        if (nodeRun?.status === "WAITING") {
          const history = attemptHistory(nodeRun.history, nodeRun.id);

          const last = history.at(-1);

          await tx.workflowNodeRun.update({
            where: { id: nodeRun.id },

            data: {
              status: "FAILED",

              error: "Human interaction expired",

              completedAt: now,

              wakeAt: null,

              history: last
                ? withAttempt(history, last.attempt, {
                    status: "FAILED",

                    error: "Human interaction expired",

                    completedAt: now.toISOString(),

                    durationMs: now.getTime() - Date.parse(last.startedAt),

                    logs: [{ level: "error", message: "Human interaction expired" }],
                  })
                : history,
            },
          });

          await updateRunEvent(tx, {
            runId,

            spaceId,

            type: "node.failed",

            nodeId: interaction.nodeId,

            data: { reason: "human_interaction_expired", interactionId: interaction.id },
          });
        }

        await updateRunEvent(tx, {
          runId,

          spaceId,

          type: "human.expired",

          nodeId: interaction.nodeId,

          data: { interactionId: interaction.id, interactionType: interaction.type },
        });
      }

      const rows = await tx.workflowHumanInteraction.findMany({
        where: {
          workflowRunId: runId,

          spaceId,

          status: { in: ["APPROVED", "REJECTED", "RESPONDED"] },
        },

        orderBy: [{ nodeId: "asc" }, { iteration: "desc" }],
      });

      const latest = new Map<string, (typeof rows)[number]>();

      for (const row of rows) if (!latest.has(row.nodeId)) latest.set(row.nodeId, row);

      for (const interaction of latest.values()) {
        const nodeRun = await tx.workflowNodeRun.findFirst({
          where: { workflowRunId: runId, spaceId, nodeId: interaction.nodeId },
        });

        if (nodeRun?.status !== "WAITING") continue;

        const node = definition.nodes.find(({ id }) => id === interaction.nodeId);

        if (!node) continue;

        const responses = jsonObjectArray(interaction.responses);

        const response = responses.at(-1) ?? {};

        const decision = response.decision;

        const comment = typeof response.comment === "string" ? response.comment : "";

        const values = jsonObject(response.values);

        if (
          interaction.type === "review" &&
          ["changes", "request_changes"].includes(String(decision)) &&
          interaction.reviewAgentNodeId
        ) {
          const agentRun = await tx.workflowNodeRun.findFirst({
            where: {
              workflowRunId: runId,

              spaceId,

              nodeId: interaction.reviewAgentNodeId,
            },
          });

          if (agentRun) {
            const interactionHistory = jsonObjectArray(interaction.history);

            const feedbackForwarded = interactionHistory.some(
              (entry) => entry.type === "feedback_forwarded",
            );

            const agentAttempts = attemptHistory(agentRun.history, agentRun.id);

            const requested = interactionHistory.find((entry) => entry.type === "requested");

            const baseAttempt =
              requested && typeof requested.agentAttempt === "number" ? requested.agentAttempt : 0;

            if (!feedbackForwarded && agentRun.status === "COMPLETED") {
              await tx.workflowNodeRun.update({
                where: { id: agentRun.id },

                data: {
                  status: "READY",

                  agentRunId: null,

                  agentTaskId: null,

                  wakeAt: null,

                  error: null,
                },
              });

              await tx.workflowHumanInteraction.update({
                where: { id: interaction.id },

                data: {
                  history: [
                    ...interactionHistory,

                    { type: "feedback_forwarded", createdAt: now.toISOString() },
                  ] as Prisma.InputJsonValue,
                },
              });

              await updateRunEvent(tx, {
                runId,

                spaceId,

                type: "human.feedback_forwarded",

                nodeId: interaction.nodeId,

                data: {
                  interactionId: interaction.id,

                  agentNodeId: agentRun.nodeId,

                  iteration: interaction.iteration,
                },
              });

              continue;
            }

            if (
              feedbackForwarded &&
              agentRun.status === "COMPLETED" &&
              agentAttempts.length > baseAttempt
            ) {
              const previous = await tx.workflowHumanInteraction.aggregate({
                where: { workflowRunId: runId, nodeId: interaction.nodeId, spaceId },

                _max: { iteration: true },
              });

              const iteration = (previous._max.iteration ?? interaction.iteration) + 1;

              const reviewNode = definition.nodes.find(({ id }) => id === interaction.nodeId);

              const expiresAt =
                reviewNode?.type === "human.review" && reviewNode.config.timeoutSeconds
                  ? new Date(now.getTime() + reviewNode.config.timeoutSeconds * 1_000)
                  : null;

              const oldContext = jsonObject(interaction.context);

              const newContext = {
                ...oldContext,

                reviewedResult: agentRun.output,

                requestedChanges: comment,

                reviewIteration: iteration,
              };

              const created = await tx.workflowHumanInteraction.create({
                data: {
                  spaceId,

                  workflowRunId: runId,

                  nodeId: interaction.nodeId,

                  iteration,

                  type: "review",

                  status: "AWAITING_RESPONSE",

                  title: interaction.title,

                  description: interaction.description,

                  instructions: interaction.instructions,

                  criteria: interaction.criteria,

                  context: newContext as Prisma.InputJsonValue,

                  fields: [],

                  requiredApprovals: 1,

                  responses: [],

                  history: [
                    {
                      type: "requested",

                      userId: interaction.requestedByUserId,

                      agentAttempt: agentAttempts.length,

                      createdAt: now.toISOString(),
                    },

                    {
                      type: "revision_received",

                      sourceInteractionId: interaction.id,

                      createdAt: now.toISOString(),
                    },
                  ],

                  requestedByUserId: interaction.requestedByUserId,

                  reviewAgentNodeId: agentRun.nodeId,

                  expiresAt,
                },
              });

              const nodeHistory = attemptHistory(nodeRun.history, nodeRun.id);

              const reviewAttempt = nodeHistory.length + 1;

              const attemptRecord = {
                attempt: reviewAttempt,

                status: "WAITING" as const,

                input: { iteration },

                output: null,

                error: null,

                logs: [{ level: "info" as const, message: "Waiting for review of revised work" }],

                startedAt: now.toISOString(),

                completedAt: null,

                durationMs: null,
              };

              const newNodeHistory = WorkflowNodeExecutionSchema.shape.attemptRecords.parse([
                ...nodeHistory,

                attemptRecord,
              ]);

              await tx.workflowNodeRun.update({
                where: { id: nodeRun.id },

                data: {
                  output: { interactionId: created.id, type: "review", iteration },

                  wakeAt: expiresAt,

                  history: newNodeHistory,
                },
              });

              const currentRun = await tx.workflowRun.findFirst({
                where: { id: runId, spaceId },

                select: { wakeAt: true },
              });

              const nextWake =
                expiresAt && currentRun?.wakeAt && currentRun.wakeAt < expiresAt
                  ? currentRun.wakeAt
                  : (expiresAt ?? currentRun?.wakeAt ?? null);

              await tx.workflowRun.updateMany({
                where: { id: runId, spaceId },

                data: { wakeAt: nextWake },
              });

              if (nextWake) await deps.jobs.enqueueIn(tx, workflowContinuationJob(runId, nextWake));

              await updateRunEvent(tx, {
                runId,

                spaceId,

                type: "human.requested",

                nodeId: interaction.nodeId,

                data: {
                  interactionId: created.id,

                  interactionType: "review",

                  iteration,

                  sourceInteractionId: interaction.id,
                },
              });

              continue;
            }

            if (agentRun.status !== "COMPLETED") continue;
          }
        }

        let output: Record<string, unknown>;

        let activePorts: string[];

        let failNode = false;

        if (interaction.type === "approval") {
          const approved = interaction.status === "APPROVED";

          const rejected = interaction.status === "REJECTED";

          output = {
            decision: approved ? "approved" : "rejected",

            responses,

            comment,

            context: interaction.context,
          };

          activePorts = [approved ? "approved" : "rejected"];

          failNode = rejected && node.type === "human.approval" && node.config.onReject === "fail";
        } else if (interaction.type === "review") {
          output = {
            decision,

            comment,

            responses,

            context: interaction.context,
          };

          activePorts = [
            decision === "accept" ? "approved" : decision === "reject" ? "rejected" : "changes",
          ];
        } else {
          output = { values, context: interaction.context };

          if (node.type === "human.user_input" && node.config.variableName)
            output[node.config.variableName] = Object.values(values)[0] ?? null;

          activePorts = ["out"];
        }

        const history = attemptHistory(nodeRun.history, nodeRun.id);

        const last = history.at(-1);

        const status = failNode ? "FAILED" : "COMPLETED";

        if (last) {
          assertWorkflowNodeTransition("WAITING", status);

          await tx.workflowNodeRun.update({
            where: { id: nodeRun.id },

            data: {
              status,

              output: output as Prisma.InputJsonValue,

              activePorts,

              error: failNode ? "Approval was rejected" : null,

              completedAt: now,

              wakeAt: null,

              durationMs: now.getTime() - nodeRun.startedAt!.getTime(),

              history: withAttempt(history, last.attempt, {
                status,

                output,

                ...(failNode ? { error: "Approval was rejected" } : { error: null }),

                logs: [
                  {
                    level: failNode ? "warning" : "info",

                    message: failNode ? "Approval was rejected" : "Human response received",
                  },
                ],

                completedAt: now.toISOString(),

                durationMs: now.getTime() - Date.parse(last.startedAt),
              }),
            },
          });
        }

        await updateRunEvent(tx, {
          runId,

          spaceId,

          type: failNode ? "node.failed" : "node.completed",

          nodeId: node.id,

          data: {
            humanInteractionId: interaction.id,

            decision: typeof decision === "string" ? decision : interaction.status.toLowerCase(),
          },
        });
      }
    });
  }
  return resolveHumanInteractions;
}
