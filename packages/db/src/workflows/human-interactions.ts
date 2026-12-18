import type { JobPublisher } from "@rakazo/adapter-kit";
import { WorkflowHumanInteractionSchema } from "@rakazo/contracts";
import { validateWorkflowHumanInput } from "@rakazo/core";
import { isOwnerRole } from "../billing/billing.js";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { appendWorkflowRunEvent } from "./workflows.js";

type HumanDecision = "approve" | "reject" | "accept" | "changes" | "request_changes";

function jsonArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
}

function enqueueContinuation(tx: Prisma.TransactionClient, jobs: JobPublisher, runId: string) {
  return jobs.enqueueIn(tx, {
    name: "workflow.continue",
    payload: { runId },
    availableAt: new Date(),
    replaceKey: `workflow:${runId}`,
    maxAttempts: 25,
  });
}

export async function answerWorkflowHumanInteraction(
  prisma: PrismaClient,
  input: {
    spaceId: string;
    userId: string;
    interactionId: string;
    decision?: HumanDecision;
    comment: string;
    values: Record<string, unknown>;
    jobs: JobPublisher;
  },
): Promise<
  | { kind: "answered"; runId: string; completed: boolean }
  | { kind: "missing" | "forbidden" | "expired" | "completed" | "invalid"; message?: string }
> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM workflow_human_interactions
      WHERE id = ${input.interactionId} AND "spaceId" = ${input.spaceId}
      FOR UPDATE
    `;
    if (!locked[0]) return { kind: "missing" };
    const interaction = await tx.workflowHumanInteraction.findFirst({
      where: { id: input.interactionId, spaceId: input.spaceId },
    });
    if (!interaction) return { kind: "missing" };
    const member = await tx.spaceMember.findFirst({
      where: { spaceId: input.spaceId, userId: input.userId },
      select: { id: true, role: true },
    });
    if (!member) return { kind: "forbidden" };
    if (
      interaction.type === "approval" &&
      interaction.approverPolicy === "space_owners" &&
      !isOwnerRole(member.role)
    )
      return { kind: "forbidden" };
    if (interaction.status !== "AWAITING_RESPONSE") return { kind: "completed" };
    const now = new Date();
    if (interaction.expiresAt && interaction.expiresAt <= now) return { kind: "expired" };

    let values = input.values;
    if (interaction.type === "user_input") {
      const fields = WorkflowHumanInteractionSchema.shape.fields.parse(interaction.fields);
      const validation = validateWorkflowHumanInput(fields, input.values);
      if (!validation.valid) return { kind: "invalid", message: validation.message };
      values = validation.values;
    } else if (Object.keys(values).length > 0) {
      return { kind: "invalid", message: "This interaction does not accept field values." };
    }

    const decision = input.decision ?? null;
    if (interaction.type === "approval" && !["approve", "reject"].includes(decision ?? ""))
      return { kind: "invalid", message: "Choose approve or reject." };
    if (
      interaction.type === "review" &&
      !["accept", "changes", "request_changes", "reject"].includes(decision ?? "")
    )
      return { kind: "invalid", message: "Choose accept, request changes, or reject." };
    if (interaction.type === "user_input" && decision !== null)
      return { kind: "invalid", message: "This interaction accepts field values only." };

    const responses = jsonArray(interaction.responses);
    if (responses.some((response) => response.userId === input.userId))
      return { kind: "completed" };
    const response = {
      userId: input.userId,
      userName:
        (await tx.user.findFirst({ where: { id: input.userId }, select: { name: true } }))?.name ??
        "Space member",
      decision,
      comment: input.comment,
      values,
      createdAt: now.toISOString(),
    };
    const nextResponses = [...responses, response];
    const normalizedDecision = decision === "request_changes" ? "changes" : decision;
    const finalApproval =
      interaction.type !== "approval"
        ? true
        : normalizedDecision === "reject" ||
          nextResponses.filter((entry) => entry.decision === "approve").length >=
            interaction.requiredApprovals;
    const status =
      interaction.type === "approval"
        ? normalizedDecision === "reject"
          ? "REJECTED"
          : finalApproval
            ? "APPROVED"
            : "AWAITING_RESPONSE"
        : interaction.type === "review"
          ? "RESPONDED"
          : "RESPONDED";
    const completed = status !== "AWAITING_RESPONSE";
    const history = [
      ...jsonArray(interaction.history),
      {
        type: completed ? "response_completed" : "response_received",
        userId: input.userId,
        decision: normalizedDecision,
        comment: input.comment,
        createdAt: now.toISOString(),
      },
    ];
    await tx.workflowHumanInteraction.update({
      where: { id: interaction.id },
      data: {
        status,
        responses: nextResponses as Prisma.InputJsonValue,
        history: history as Prisma.InputJsonValue,
        ...(completed ? { completedAt: now } : {}),
      },
    });
    await appendWorkflowRunEvent(tx, {
      spaceId: input.spaceId,
      runId: interaction.workflowRunId,
      nodeId: interaction.nodeId,
      type: completed ? "human.response_completed" : "human.response_received",
      data: {
        interactionId: interaction.id,
        interactionType: interaction.type,
        iteration: interaction.iteration,
        ...(normalizedDecision ? { decision: normalizedDecision } : {}),
        userId: input.userId,
      },
    });
    if (completed) await enqueueContinuation(tx, input.jobs, interaction.workflowRunId);
    return { kind: "answered", runId: interaction.workflowRunId, completed };
  });
}
