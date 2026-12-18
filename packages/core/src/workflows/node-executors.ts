import type { WorkflowNode, WorkflowNodeType } from "@rakazo/contracts";
import { workflowNodePorts } from "@rakazo/contracts";
import { evaluateWorkflowCondition, resolveWorkflowValue } from "./expression.js";

export type WorkflowNodeExecutorContext = {
  node: WorkflowNode;
  runInput: Record<string, unknown>;
  variables: Record<string, unknown>;
  predecessorOutputs: ReadonlyMap<string, Record<string, unknown>>;
  /** Metadata for completed ancestor outputs. Older executor callers may omit it. */
  predecessorNodes?: ReadonlyMap<string, Pick<WorkflowNode, "id" | "name" | "type">>;
  /** The trigger that supplied runInput, when known by the engine. */
  triggerNode?: Pick<WorkflowNode, "id" | "name" | "type">;
  workflow: {
    id: string;
    runId: string;
    version: number;
    triggerSource: string;
    spaceId?: string;
    userId?: string;
  };
  attempt?: number;
  signal: AbortSignal;
};

type WorkflowNodeExecutionResult = {
  output: Record<string, unknown>;
  /** Only connected ports named here activate their outgoing edges. */
  activePorts?: string[];
  /** Wait nodes persist this deadline and return control to the durable scheduler. */
  waitUntil?: Date;
  logs?: { level: "info" | "warning" | "error"; message: string }[];
  /** Rakazo task correlation, persisted beside the output for completion wakeups. */
  agentRunId?: string;
  agentTaskId?: string;
};

type WorkflowNodeExecutor = (
  context: WorkflowNodeExecutorContext,
) => Promise<WorkflowNodeExecutionResult>;

export class WorkflowRetryableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkflowRetryableError";
  }
}

type WorkflowNodeExecutorRegistry = Readonly<Record<WorkflowNodeType, WorkflowNodeExecutor>>;

export type WorkflowExecutorOverrides = Partial<Record<WorkflowNodeType, WorkflowNodeExecutor>>;

const notSupported =
  (type: WorkflowNodeType): WorkflowNodeExecutor =>
  async () => {
    throw new Error(`Node type ${type} is not supported by the workflow engine yet`);
  };

function valueContext(context: WorkflowNodeExecutorContext) {
  return {
    input: context.runInput,
    variables: context.variables,
    predecessorOutputs: context.predecessorOutputs,
  };
}

export function createWorkflowNodeExecutorRegistry(
  overrides: WorkflowExecutorOverrides = {},
): WorkflowNodeExecutorRegistry {
  const supported: WorkflowExecutorOverrides = {
    "trigger.manual": async ({ runInput }) => ({
      output: { input: runInput },
      logs: [{ level: "info", message: "Manual trigger received execution input" }],
    }),
    "logic.if_else": async (context) => {
      if (context.node.type !== "logic.if_else") throw new Error("Invalid If / Else node");
      const condition = evaluateWorkflowCondition(
        context.node.config.expression,
        valueContext(context),
      );
      return {
        output: { condition },
        activePorts: [condition ? "true" : "false"],
      };
    },
    "logic.switch": async (context) => {
      if (context.node.type !== "logic.switch") throw new Error("Invalid Switch node");
      const selected = resolveWorkflowValue(context.node.config.expression, valueContext(context));
      const cases = context.node.config.caseValues
        .split("\n")
        .map((value) => value.trim())
        .filter(Boolean);
      const index = cases.indexOf(String(selected));
      return {
        output: { selected: selected ?? null },
        activePorts: [index < 0 ? "default" : `case-${index + 1}`],
      };
    },
    "logic.transform": async (context) => {
      if (context.node.type !== "logic.transform") throw new Error("Invalid Transform node");
      return {
        output: resolveWorkflowValue(context.node.config.mapping, valueContext(context)) as Record<
          string,
          unknown
        >,
      };
    },
    "logic.parallel": async (context) => {
      if (context.node.type !== "logic.parallel") throw new Error("Invalid Parallel node");
      return {
        output: { branches: context.node.config.branches },
        activePorts: workflowNodePorts(context.node).outputs.map(({ id }) => id),
      };
    },
    "logic.merge": async (context) => ({
      output: {
        sources: Object.fromEntries(
          [...context.predecessorOutputs.entries()].map(([id, output]) => [id, output]),
        ),
      },
    }),
    "logic.wait": async (context) => {
      if (context.node.type !== "logic.wait") throw new Error("Invalid Wait node");
      const waitUntil = new Date(Date.now() + context.node.config.durationSeconds * 1000);
      return { output: { waitUntil: waitUntil.toISOString() }, waitUntil };
    },
  };
  const overridesByType = { ...supported, ...overrides };
  return Object.fromEntries(
    [
      "trigger.manual",
      "trigger.webhook",
      "trigger.schedule",
      "trigger.git_event",
      "agent.rakazo",
      "agent.rakazo_chief",
      "agent.specialized_bot",
      "executor.http_request",
      "executor.shell_command",
      "executor.docker_build",
      "executor.test_runner",
      "logic.if_else",
      "logic.switch",
      "logic.transform",
      "logic.parallel",
      "logic.merge",
      "logic.wait",
      "human.approval",
      "human.user_input",
      "human.review",
    ].map((type) => [
      type,
      overridesByType[type as WorkflowNodeType] ?? notSupported(type as WorkflowNodeType),
    ]),
  ) as WorkflowNodeExecutorRegistry;
}
