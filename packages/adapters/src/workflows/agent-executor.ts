import type { AgentExecutionInput, AgentExecutionOutput } from "@rakazo/contracts";
import {
  AgentExecutionOutputSchema,
  AgentTaskReferenceSchema,
  workflowNodeDefaultTimeoutSeconds,
} from "@rakazo/contracts";
import type { WorkflowExecutorOverrides, WorkflowNodeExecutorContext } from "@rakazo/core";
import { resolveWorkflowValue, WorkflowRetryableError } from "@rakazo/core";
import type { AgentGateway } from "./agent-gateway.js";
import { AgentGatewayError } from "./agent-gateway.js";
import { buildWorkflowAgentInputs } from "./context-builder.js";
import { safeError } from "./engine-data.js";

function valueContext(context: WorkflowNodeExecutorContext) {
  return {
    input: context.runInput,
    variables: context.variables,
    predecessorOutputs: context.predecessorOutputs,
  };
}

function outputRecord(value: AgentExecutionOutput) {
  return AgentExecutionOutputSchema.parse(value) as unknown as Record<string, unknown>;
}

export function createRakazoAgentExecutors(gateway: AgentGateway): WorkflowExecutorOverrides {
  const execute = async (context: WorkflowNodeExecutorContext) => {
    const node = context.node;
    if (
      node.type !== "agent.rakazo" &&
      node.type !== "agent.rakazo_chief" &&
      node.type !== "agent.specialized_bot"
    )
      throw new Error("Invalid Rakazo agent node");
    if (node.type === "agent.rakazo" && !node.config.agentId)
      throw new Error("Select an agent before publishing this workflow");
    if (node.type === "agent.specialized_bot" && !node.config.botId)
      throw new Error("Select a bot before publishing this workflow");

    const kind = node.type === "agent.rakazo_chief" ? "chief" : "agent";
    const selectedAgentId =
      node.type === "agent.rakazo"
        ? node.config.agentId
        : node.type === "agent.specialized_bot"
          ? node.config.botId
          : undefined;
    const spaceId = context.workflow.spaceId;
    const userId = context.workflow.userId;
    if (!spaceId || !userId) throw new Error("Workflow execution owner is missing");
    try {
      const output = await gateway.start(
        {
          spaceId,
          userId,
          workflowRunId: context.workflow.runId,
          nodeId: node.id,
          kind,
          ...(selectedAgentId ? { agentId: selectedAgentId } : {}),
          attempt: context.attempt ?? 1,
          instructions: String(
            resolveWorkflowValue(node.config.instructions, valueContext(context)),
          ),
          context: String(resolveWorkflowValue(node.config.context, valueContext(context))),
          inputs: buildWorkflowAgentInputs({
            runInput: context.runInput,
            triggerSource: context.workflow.triggerSource,
            triggerNode: context.triggerNode,
            predecessorOutputs: context.predecessorOutputs,
            predecessorNodes: context.predecessorNodes,
            mappedInputs: resolveWorkflowValue(node.config.inputMapping, valueContext(context)) as
              | Record<string, unknown>
              | undefined,
          }) as AgentExecutionInput["inputs"],
          responseFormat: node.config.responseFormat,
        },
        context.signal,
      );
      const timeoutSeconds =
        node.execution?.timeoutSeconds ?? workflowNodeDefaultTimeoutSeconds(node.type);
      return {
        output: outputRecord(output),
        agentRunId: output.reference.runId,
        agentTaskId: output.reference.taskId,
        waitUntil: new Date(Date.now() + timeoutSeconds * 1_000),
        logs: [
          { level: "info" as const, message: `Rakazo task ${output.reference.taskId} queued` },
        ],
      };
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      const message = safeError(error);
      if (error instanceof AgentGatewayError && error.retryable)
        throw new WorkflowRetryableError(message, { cause: error });
      throw new Error(message, { cause: error });
    }
  };
  return {
    "agent.rakazo": execute,
    "agent.rakazo_chief": execute,
    "agent.specialized_bot": execute,
  };
}

export function agentReference(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return AgentTaskReferenceSchema.safeParse((value as Record<string, unknown>).reference).success
    ? AgentTaskReferenceSchema.parse((value as Record<string, unknown>).reference)
    : null;
}
