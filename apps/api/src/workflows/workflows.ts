import type { Actor } from "@rakazo/contracts";
import { ClientError, validateWorkflowDefinition } from "@rakazo/core";
import {
  answerWorkflowHumanInteraction,
  createWorkflow,
  createWorkflowRun,
  getWorkflow,
  getWorkflowNodeRun,
  getWorkflowRun,
  listWorkflowRuns,
  listWorkflows,
  publishWorkflow,
  removeWorkflow,
  requestWorkflowRunCancellation,
  updateWorkflowDraft,
} from "@rakazo/db";
import type { RouterContext } from "../routes/context.js";
import { hasRakazoChief, workflowAgentReferenceIssues } from "./workflow-agent-references.js";

async function availableAgents(repos: RouterContext["repos"], actor: Actor) {
  const bots = await repos.listBots(actor);
  return {
    botIds: new Set(bots.map((bot) => bot.id)),
    chiefAvailable: hasRakazoChief(bots),
  };
}

export function workflowsRoutes(ctx: RouterContext) {
  const { authed, deps, repos } = ctx;
  return {
    workflows: {
      list: authed.workflows.list.handler(({ context }) =>
        listWorkflows(deps.prisma, context.actor.spaceId),
      ),
      get: authed.workflows.get.handler(async ({ context, input }) => {
        const result = await getWorkflow(deps.prisma, context.actor.spaceId, input.workflowId);
        if (!result) throw new ClientError("NOT_FOUND", "Workflow not found.");
        return result;
      }),
      create: authed.workflows.create.handler(({ context, input }) =>
        createWorkflow(deps.prisma, {
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          name: input.name,
        }),
      ),
      update: authed.workflows.update.handler(async ({ context, input }) => {
        if (input.definition) {
          const issues = [
            ...validateWorkflowDefinition(input.definition),
            ...(await workflowAgentReferenceIssues(input.definition, () =>
              availableAgents(repos, context.actor),
            )),
          ];
          if (issues.length > 0)
            throw new ClientError(
              "BAD_REQUEST",
              "Workflow definition is invalid.",
              "INVALID_WORKFLOW",
              {
                details: { issues },
              },
            );
        }
        const { workflowId, expectedUpdatedAt, ...changes } = input;
        const result = await updateWorkflowDraft(deps.prisma, {
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          id: workflowId,
          expectedUpdatedAt: new Date(expectedUpdatedAt),
          ...changes,
        });
        if (result === null) throw new ClientError("NOT_FOUND", "Workflow not found.");
        if (result === "conflict")
          throw new ClientError("CONFLICT", "Workflow changed. Reload and try again.");
        return result;
      }),
      validate: authed.workflows.validate.handler(async ({ context, input }) => {
        const result = await getWorkflow(deps.prisma, context.actor.spaceId, input.workflowId);
        if (!result) throw new ClientError("NOT_FOUND", "Workflow not found.");
        const issues = [
          ...validateWorkflowDefinition(result.workflow.definition, true),
          ...(await workflowAgentReferenceIssues(result.workflow.definition, () =>
            availableAgents(repos, context.actor),
          )),
        ];
        return {
          valid: issues.length === 0,
          issues,
        };
      }),
      publish: authed.workflows.publish.handler(async ({ context, input }) => {
        const current = await getWorkflow(deps.prisma, context.actor.spaceId, input.workflowId);
        if (!current) throw new ClientError("NOT_FOUND", "Workflow not found.");
        const issues = [
          ...validateWorkflowDefinition(current.workflow.definition, true),
          ...(await workflowAgentReferenceIssues(current.workflow.definition, () =>
            availableAgents(repos, context.actor),
          )),
        ];
        if (issues.length > 0)
          throw new ClientError(
            "BAD_REQUEST",
            "Workflow cannot be published.",
            "INVALID_WORKFLOW",
            {
              details: { issues },
            },
          );
        const result = await publishWorkflow(deps.prisma, {
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          id: input.workflowId,
          expectedUpdatedAt: new Date(input.expectedUpdatedAt),
        });
        if (!result) throw new ClientError("NOT_FOUND", "Workflow not found.");
        if (result === "conflict")
          throw new ClientError("CONFLICT", "Workflow changed. Reload and try again.");
        return result;
      }),
      remove: authed.workflows.remove.handler(async ({ context, input }) => {
        const result = await removeWorkflow(deps.prisma, context.actor.spaceId, input.workflowId);
        if (result === "missing") throw new ClientError("NOT_FOUND", "Workflow not found.");
        if (result === "has-active-runs")
          throw new ClientError(
            "CONFLICT",
            "Cancel active executions before deleting this workflow.",
          );
        return { ok: true as const };
      }),
      startRun: authed.workflows.startRun.handler(async ({ context, input }) => {
        const { workflowId, ...runInput } = input;
        const run = await createWorkflowRun(deps.prisma, {
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          workflowId,
          jobs: deps.jobs,
          ...runInput,
        });
        if (!run) throw new ClientError("CONFLICT", "Publish this workflow before starting it.");
        deps.workflowRunner?.start(run.id);
        return run;
      }),
      getRun: authed.workflows.getRun.handler(async ({ context, input }) => {
        const run = await getWorkflowRun(deps.prisma, context.actor.spaceId, input.runId);
        if (!run) throw new ClientError("NOT_FOUND", "Workflow execution not found.");
        return run;
      }),
      getNodeRun: authed.workflows.getNodeRun.handler(async ({ context, input }) => {
        const node = await getWorkflowNodeRun(
          deps.prisma,
          context.actor.spaceId,
          input.runId,
          input.nodeId,
        );
        if (!node) throw new ClientError("NOT_FOUND", "Workflow node execution not found.");
        return node;
      }),
      listRuns: authed.workflows.listRuns.handler(async ({ context, input }) => {
        const workflow = await getWorkflow(deps.prisma, context.actor.spaceId, input.workflowId);
        if (!workflow) throw new ClientError("NOT_FOUND", "Workflow not found.");
        return listWorkflowRuns(deps.prisma, context.actor.spaceId, input.workflowId, input.limit);
      }),
      cancelRun: authed.workflows.cancelRun.handler(async ({ context, input }) => {
        const result = await requestWorkflowRunCancellation(
          deps.prisma,
          context.actor.spaceId,
          input.runId,
          deps.jobs,
        );
        if (result === "missing")
          throw new ClientError("NOT_FOUND", "Workflow execution not found.");
        if (result === "not-running")
          throw new ClientError("CONFLICT", "This execution has already finished.");
        if (result === "requested") deps.workflowRunner?.cancel(input.runId);
        return { ok: true as const };
      }),
      answerInteraction: authed.workflows.answerInteraction.handler(async ({ context, input }) => {
        const result = await answerWorkflowHumanInteraction(deps.prisma, {
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          ...input,
          jobs: deps.jobs,
        });
        if (result.kind === "missing")
          throw new ClientError("NOT_FOUND", "Workflow interaction not found.");
        if (result.kind === "forbidden")
          throw new ClientError("FORBIDDEN", "You are not a member of this Space.");
        if (result.kind === "expired")
          throw new ClientError("CONFLICT", "This workflow interaction has expired.");
        if (result.kind === "completed")
          throw new ClientError("CONFLICT", "This workflow interaction has already been answered.");
        if (result.kind === "invalid")
          throw new ClientError("BAD_REQUEST", result.message ?? "The response is invalid.");
        if (result.kind !== "answered")
          throw new ClientError("CONFLICT", "Could not record the response.");
        await deps.events.publishSpaceChange?.(context.actor.spaceId, "workflows");
        if (result.completed) deps.workflowRunner?.start(result.runId);
        return { ok: true as const, completed: result.completed };
      }),
    },
  };
}
