import * as z from "zod";
import { Id, IsoDate } from "../ids.js";

const WORKFLOW_DEFINITION_SCHEMA_VERSION = 1;
const WORKFLOW_NODE_LIMIT = 200;
const WORKFLOW_EDGE_LIMIT = 500;

export const WORKFLOW_NODE_TYPES = [
  "trigger.manual",
  "trigger.webhook",
  "trigger.schedule",
  "trigger.git_event",
  "agent.rakazo",
  "agent.rakazo_chief",
  "agent.specialized_bot",
  "executor.http_request",
  "logic.if_else",
  "logic.switch",
  "logic.transform",
  "logic.parallel",
  "logic.merge",
  "logic.wait",
  "human.approval",
  "human.user_input",
  "human.review",
] as const;

export const WorkflowNodeLibraryTypeSchema = z.enum(WORKFLOW_NODE_TYPES);
export type WorkflowNodeLibraryType = z.infer<typeof WorkflowNodeLibraryTypeSchema>;

/** Kept only so existing drafts and run history can be opened and cleaned up. */
export const LEGACY_WORKFLOW_COMMAND_NODE_TYPES = [
  "executor.shell_command",
  "executor.docker_build",
  "executor.test_runner",
] as const;
const WorkflowNodeTypeSchema = z.enum([
  ...WORKFLOW_NODE_TYPES,
  ...LEGACY_WORKFLOW_COMMAND_NODE_TYPES,
]);
export type WorkflowNodeType = z.infer<typeof WorkflowNodeTypeSchema>;

export function workflowNodeDefaultTimeoutSeconds(type: WorkflowNodeType) {
  return type === "agent.rakazo" ||
    type === "agent.rakazo_chief" ||
    type === "agent.specialized_bot"
    ? 300
    : 30;
}

const ManualTriggerConfigSchema = z.object({}).strict();
const WebhookTriggerConfigSchema = z
  .object({
    method: z.enum(["GET", "POST", "PUT", "PATCH"]).default("POST"),
    path: z.string().max(200).default(""),
  })
  .strict();
const ScheduleTriggerConfigSchema = z
  .object({ cron: z.string().max(120).default(""), timezone: z.string().max(100).default("UTC") })
  .strict();
const GitEventTriggerConfigSchema = z
  .object({
    event: z.enum(["push", "pull_request", "issue", "release"]).default("push"),
    branch: z.string().max(200).default(""),
  })
  .strict();
const AgentResponseFormatSchema = z.enum(["text", "json"]).default("text");
const AgentContextConfigSchema = {
  instructions: z.string().max(16_000).default(""),
  context: z.string().max(16_000).default(""),
  inputMapping: z.record(z.string().min(1).max(100), z.string().max(2_000)).default({}),
  responseFormat: AgentResponseFormatSchema,
};
const RakazoAgentConfigSchema = z
  .object({ ...AgentContextConfigSchema, agentId: Id.optional() })
  .strict();
// `agentId` remains accepted for drafts created before Chief was resolved by Space.
const RakazoChiefConfigSchema = z
  .object({ ...AgentContextConfigSchema, agentId: Id.optional() })
  .strict();
const SpecializedBotConfigSchema = z
  .object({ ...AgentContextConfigSchema, botId: Id.optional() })
  .strict();
const HttpRequestConfigSchema = z
  .object({
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
    url: z.string().max(2048).default(""),
    headers: z.record(z.string().min(1).max(100), z.string().max(2000)).default({}),
    query: z.record(z.string().min(1).max(100), z.string().max(2000)).default({}),
    body: z.json().optional(),
    timeoutSeconds: z.number().int().min(1).max(300).default(30),
  })
  .strict();
// Retained only so existing drafts can be opened and cleaned up.
const ShellCommandConfigSchema = z
  .object({
    command: z.string().max(32_000).default(""),
    workingDirectory: z.string().max(500).default("."),
  })
  .strict();
const DockerBuildConfigSchema = z
  .object({
    contextPath: z.string().max(500).default("."),
    dockerfile: z.string().max(500).default("Dockerfile"),
    image: z.string().max(300).default(""),
  })
  .strict();
const TestRunnerConfigSchema = z
  .object({
    command: z.string().max(32_000).default("pnpm test"),
    workingDirectory: z.string().max(500).default("."),
  })
  .strict();
const IfElseConfigSchema = z.object({ expression: z.string().max(4000).default("") }).strict();
const SwitchConfigSchema = z
  .object({
    expression: z.string().max(4000).default(""),
    caseValues: z.string().max(4000).default(""),
  })
  .strict();
const TransformConfigSchema = z
  .object({
    mapping: z
      .record(z.string().min(1).max(100), z.json())
      .default({})
      .refine((mapping) => Object.keys(mapping).length <= 100),
  })
  .strict();
const ParallelConfigSchema = z
  .object({ branches: z.number().int().min(2).max(8).default(2) })
  .strict();
const MergeConfigSchema = z
  .object({ mode: z.enum(["wait_all", "first_complete"]).default("wait_all") })
  .strict();
const WaitConfigSchema = z
  .object({ durationSeconds: z.number().int().min(1).max(86_400).default(60) })
  .strict();
const HumanTimeoutConfigSchema = z.object({
  timeoutSeconds: z.number().int().min(1).max(2_592_000).optional(),
});
const ApprovalConfigSchema = z
  .object({
    title: z.string().max(200).default("Approval required"),
    message: z.string().max(2000).default(""),
    instructions: z.string().max(4000).default(""),
    context: z.string().max(16_000).default(""),
    criteria: z.string().max(4000).default(""),
    requiredApprovals: z.number().int().min(1).max(20).default(1),
    approverPolicy: z.enum(["space_members", "space_owners"]).default("space_members"),
    onReject: z.enum(["continue", "fail"]).default("continue"),
    ...HumanTimeoutConfigSchema.shape,
  })
  .strict();
const UserInputFieldSchema = z
  .object({
    id: z.string().min(1).max(100),
    label: z.string().trim().min(1).max(200),
    type: z.enum([
      "short_text",
      "long_text",
      "number",
      "single_select",
      "multi_select",
      "confirmation",
      "date",
      "structured",
    ]),
    description: z.string().max(2000).default(""),
    required: z.boolean().default(true),
    defaultValue: z.json().optional(),
    options: z.array(z.string().max(200)).max(100).default([]),
    min: z.number().optional(),
    max: z.number().optional(),
  })
  .strict();
const UserInputConfigSchema = z
  .object({
    title: z.string().max(200).default("Information needed"),
    description: z.string().max(2000).default(""),
    instructions: z.string().max(4000).default(""),
    fields: z.array(UserInputFieldSchema).max(50).default([]),
    prompt: z.string().max(2000).optional(),
    variableName: z.string().max(100).optional(),
    required: z.boolean().optional(),
    ...HumanTimeoutConfigSchema.shape,
  })
  .strict();
const ReviewConfigSchema = z
  .object({
    title: z.string().max(200).default("Review required"),
    instructions: z.string().max(4000).default(""),
    context: z.string().max(16_000).default(""),
    ...HumanTimeoutConfigSchema.shape,
  })
  .strict();

const WorkflowNodeConfigSchemas = {
  "trigger.manual": ManualTriggerConfigSchema,
  "trigger.webhook": WebhookTriggerConfigSchema,
  "trigger.schedule": ScheduleTriggerConfigSchema,
  "trigger.git_event": GitEventTriggerConfigSchema,
  "agent.rakazo": RakazoAgentConfigSchema,
  "agent.rakazo_chief": RakazoChiefConfigSchema,
  "agent.specialized_bot": SpecializedBotConfigSchema,
  "executor.http_request": HttpRequestConfigSchema,
  "executor.shell_command": ShellCommandConfigSchema,
  "executor.docker_build": DockerBuildConfigSchema,
  "executor.test_runner": TestRunnerConfigSchema,
  "logic.if_else": IfElseConfigSchema,
  "logic.switch": SwitchConfigSchema,
  "logic.transform": TransformConfigSchema,
  "logic.parallel": ParallelConfigSchema,
  "logic.merge": MergeConfigSchema,
  "logic.wait": WaitConfigSchema,
  "human.approval": ApprovalConfigSchema,
  "human.user_input": UserInputConfigSchema,
  "human.review": ReviewConfigSchema,
} as const;

const AgentExecutionStatusSchema = z.enum([
  "QUEUED",
  "RUNNING",
  "WAITING_INPUT",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT",
]);

export const AgentTaskReferenceSchema = z.object({
  spaceId: Id,
  workflowRunId: Id,
  nodeId: Id,
  agentId: Id,
  taskId: Id,
  runId: Id,
});
export type AgentTaskReference = z.infer<typeof AgentTaskReferenceSchema>;

export const AgentExecutionInputSchema = z.object({
  ...AgentTaskReferenceSchema.omit({ taskId: true, runId: true, agentId: true }).shape,
  userId: Id,
  kind: z.enum(["agent", "chief"]),
  agentId: Id.optional(),
  attempt: z.number().int().min(1).max(5),
  instructions: z.string().max(16_000),
  context: z.string().max(16_000),
  inputs: z.record(z.string(), z.json()),
  responseFormat: AgentResponseFormatSchema,
});
export type AgentExecutionInput = z.infer<typeof AgentExecutionInputSchema>;

const AgentExecutionErrorSchema = z.object({
  code: z.string().min(1).max(100),
  message: z.string().max(2_000),
  retryable: z.boolean(),
});

const AgentResponseTextSchema = z.preprocess(
  (value) =>
    Array.isArray(value)
      ? value
          .flatMap((block) =>
            block &&
            typeof block === "object" &&
            "kind" in block &&
            block.kind === "text" &&
            "text" in block &&
            typeof block.text === "string"
              ? [block.text]
              : [],
          )
          .join("\n")
      : value,
  z.string().max(128_000),
);

export const AgentExecutionOutputSchema = z.object({
  reference: AgentTaskReferenceSchema,
  consolidatedRunId: Id.optional(),
  agentName: z.string().max(120),
  status: AgentExecutionStatusSchema,
  responseText: AgentResponseTextSchema.optional(),
  structuredResponse: z.json().optional(),
  durationMs: z.number().int().min(0).nullable(),
  delegations: z
    .array(
      z.object({
        runId: Id,
        agentId: Id,
        status: z.string().max(50),
        taskId: Id.optional(),
        agentName: z.string().max(120).optional(),
        task: z.string().max(2_000).optional(),
        responseText: AgentResponseTextSchema.optional(),
        durationMs: z.number().int().nonnegative().nullable().optional(),
        error: AgentExecutionErrorSchema.optional(),
      }),
    )
    .max(100),
  error: AgentExecutionErrorSchema.optional(),
});
export type AgentExecutionOutput = z.infer<typeof AgentExecutionOutputSchema>;

export type WorkflowNodeConfigMap = {
  [K in WorkflowNodeType]: z.infer<(typeof WorkflowNodeConfigSchemas)[K]>;
};

const WorkflowNodeBaseSchema = z.object({
  id: Id,
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  execution: z
    .object({
      timeoutSeconds: z.number().int().min(1).max(300).optional(),
      maxAttempts: z.number().int().min(1).max(5).default(1),
      retryDelaySeconds: z.number().int().min(0).max(60).default(1),
    })
    .strict()
    .optional(),
});

export const WorkflowNodeSchema = z.discriminatedUnion("type", [
  WorkflowNodeBaseSchema.extend({
    type: z.literal("trigger.manual"),
    config: ManualTriggerConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("trigger.webhook"),
    config: WebhookTriggerConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("trigger.schedule"),
    config: ScheduleTriggerConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("trigger.git_event"),
    config: GitEventTriggerConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("agent.rakazo"),
    config: RakazoAgentConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("agent.rakazo_chief"),
    config: RakazoChiefConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("agent.specialized_bot"),
    config: SpecializedBotConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("executor.http_request"),
    config: HttpRequestConfigSchema,
  }),
  // Legacy command nodes are intentionally absent from WorkflowNodeLibraryTypeSchema.
  WorkflowNodeBaseSchema.extend({
    type: z.literal("executor.shell_command"),
    config: ShellCommandConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("executor.docker_build"),
    config: DockerBuildConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("executor.test_runner"),
    config: TestRunnerConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({ type: z.literal("logic.if_else"), config: IfElseConfigSchema }),
  WorkflowNodeBaseSchema.extend({ type: z.literal("logic.switch"), config: SwitchConfigSchema }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("logic.transform"),
    config: TransformConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("logic.parallel"),
    config: ParallelConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({ type: z.literal("logic.merge"), config: MergeConfigSchema }),
  WorkflowNodeBaseSchema.extend({ type: z.literal("logic.wait"), config: WaitConfigSchema }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("human.approval"),
    config: ApprovalConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({
    type: z.literal("human.user_input"),
    config: UserInputConfigSchema,
  }),
  WorkflowNodeBaseSchema.extend({ type: z.literal("human.review"), config: ReviewConfigSchema }),
]);
export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;

type WorkflowNodePort = { id: string; label: string };

const DEFAULT_INPUT_PORT = [{ id: "in", label: "Input" }] as const;
const DEFAULT_OUTPUT_PORT = [{ id: "out", label: "Output" }] as const;
const NO_INPUT_PORTS = [] as const;

export function workflowNodePorts(node: WorkflowNode): {
  inputs: readonly WorkflowNodePort[];
  outputs: readonly WorkflowNodePort[];
} {
  const inputs = node.type.startsWith("trigger.") ? NO_INPUT_PORTS : DEFAULT_INPUT_PORT;
  switch (node.type) {
    case "logic.if_else":
      return {
        inputs,
        outputs: [
          { id: "true", label: "True" },
          { id: "false", label: "False" },
        ],
      };
    case "logic.switch": {
      const cases = node.config.caseValues
        .split("\n")
        .map((value) => value.trim())
        .filter(Boolean);
      return {
        inputs,
        outputs: [
          ...cases.map((label, index) => ({ id: `case-${index + 1}`, label })),
          { id: "default", label: "Default" },
        ],
      };
    }
    case "logic.parallel":
      return {
        inputs,
        outputs: Array.from({ length: node.config.branches }, (_, index) => ({
          id: `branch-${index + 1}`,
          label: `Branch ${index + 1}`,
        })),
      };
    case "human.approval":
      return {
        inputs,
        outputs: [
          { id: "approved", label: "Approved" },
          { id: "rejected", label: "Rejected" },
        ],
      };
    case "human.review":
      return {
        inputs,
        outputs: [
          { id: "approved", label: "Approved" },
          { id: "changes", label: "Changes requested" },
          { id: "rejected", label: "Rejected" },
        ],
      };
    default:
      return { inputs, outputs: DEFAULT_OUTPUT_PORT };
  }
}

const WorkflowEdgeSchema = z.object({
  id: Id,
  source: Id,
  target: Id,
  sourcePort: z.string().min(1).max(100).optional(),
  targetPort: z.string().min(1).max(100).optional(),
});
export type WorkflowEdge = z.infer<typeof WorkflowEdgeSchema>;

export const WorkflowDefinitionSchema = z.object({
  schemaVersion: z.literal(WORKFLOW_DEFINITION_SCHEMA_VERSION),
  nodes: z.array(WorkflowNodeSchema).max(WORKFLOW_NODE_LIMIT),
  edges: z.array(WorkflowEdgeSchema).max(WORKFLOW_EDGE_LIMIT),
});
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

export const WorkflowLayoutSchema = z.object({
  nodes: z.record(Id, z.object({ x: z.number().finite(), y: z.number().finite() })),
  viewport: z
    .object({ x: z.number().finite(), y: z.number().finite(), zoom: z.number().positive() })
    .optional(),
});
export type WorkflowLayout = z.infer<typeof WorkflowLayoutSchema>;

const WorkflowStatusSchema = z.enum(["DRAFT", "PUBLISHED"]);
const WorkflowRunStatusSchema = z.enum([
  "QUEUED",
  "RUNNING",
  "WAITING_HUMAN",
  "WAITING_APPROVAL",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);
const WorkflowNodeRunStatusSchema = z.enum([
  "PENDING",
  "READY",
  "RUNNING",
  "WAITING",
  "COMPLETED",
  "FAILED",
  "SKIPPED",
  "CANCELLED",
]);

const WorkflowNodeAttemptSchema = z.object({
  attempt: z.number().int().positive(),
  status: WorkflowNodeRunStatusSchema,
  input: z.record(z.string(), z.json()),
  output: z.record(z.string(), z.json()).nullable(),
  error: z.string().nullable(),
  logs: z.array(z.object({ level: z.enum(["info", "warning", "error"]), message: z.string() })),
  startedAt: IsoDate,
  completedAt: IsoDate.nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});
export type WorkflowNodeAttempt = z.infer<typeof WorkflowNodeAttemptSchema>;

export const WorkflowNodeExecutionSchema = z.object({
  nodeId: Id,
  nodeType: WorkflowNodeTypeSchema,
  status: WorkflowNodeRunStatusSchema,
  input: z.record(z.string(), z.json()),
  output: z.record(z.string(), z.json()).nullable(),
  error: z.string().nullable(),
  attempts: z.number().int().nonnegative(),
  startedAt: IsoDate.nullable(),
  completedAt: IsoDate.nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  attemptRecords: z.array(WorkflowNodeAttemptSchema),
});
export type WorkflowNodeExecution = z.infer<typeof WorkflowNodeExecutionSchema>;

const WorkflowRunEventSchema = z.object({
  sequence: z.number().int().positive(),
  type: z.string().min(1).max(100),
  nodeId: Id.nullable(),
  data: z.record(z.string(), z.json()),
  createdAt: IsoDate,
});
export type WorkflowRunEvent = z.infer<typeof WorkflowRunEventSchema>;

export const WorkflowSchema = z.object({
  id: Id,
  name: z.string().min(1).max(120),
  description: z.string().max(2000),
  status: WorkflowStatusSchema,
  latestVersion: z.number().int().nonnegative(),
  waitingRunCount: z.number().int().nonnegative().optional(),
  definition: WorkflowDefinitionSchema,
  layout: WorkflowLayoutSchema,
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type Workflow = z.infer<typeof WorkflowSchema>;

export const WorkflowVersionSchema = z.object({
  workflowId: Id,
  version: z.number().int().positive(),
  definition: WorkflowDefinitionSchema,
  layout: WorkflowLayoutSchema,
  publishedByUserId: Id,
  createdAt: IsoDate,
});
export type WorkflowVersion = z.infer<typeof WorkflowVersionSchema>;

const WorkflowNodeRunSchema = z.object({
  nodeId: Id,
  nodeType: WorkflowNodeTypeSchema,
  status: WorkflowNodeRunStatusSchema,
});
export const WorkflowRunSchema = z.object({
  id: Id,
  workflowId: Id,
  workflowVersion: z.number().int().positive(),
  status: WorkflowRunStatusSchema,
  triggerSource: z.enum(["manual", "webhook", "schedule", "git_event", "api"]),
  input: z.record(z.string(), z.json()),
  output: z.record(z.string(), z.json()),
  error: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  nodes: z.array(WorkflowNodeRunSchema),
  createdAt: IsoDate,
  startedAt: IsoDate.nullable(),
  completedAt: IsoDate.nullable(),
});
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;

export const WorkflowHumanInteractionSchema = z.object({
  id: Id,
  workflowRunId: Id,
  nodeId: Id,
  iteration: z.number().int().positive(),
  type: z.enum(["approval", "review", "user_input"]),
  status: z.enum([
    "PENDING",
    "AWAITING_RESPONSE",
    "APPROVED",
    "REJECTED",
    "RESPONDED",
    "CANCELLED",
    "EXPIRED",
  ]),
  title: z.string().max(200),
  description: z.string().max(2000),
  instructions: z.string().max(4000),
  criteria: z.string().max(4000),
  context: z.record(z.string(), z.json()),
  fields: z.array(UserInputFieldSchema),
  requiredApprovals: z.number().int().positive(),
  approverPolicy: z.enum(["space_members", "space_owners"]),
  responses: z.array(
    z.object({
      userName: z.string().max(120),
      decision: z.enum(["approve", "reject", "accept", "changes", "request_changes"]).nullable(),
      comment: z.string().max(4000),
      values: z.record(z.string(), z.json()),
      createdAt: IsoDate,
    }),
  ),
  expiresAt: IsoDate.nullable(),
  createdAt: IsoDate,
  completedAt: IsoDate.nullable(),
});
export type WorkflowHumanInteraction = z.infer<typeof WorkflowHumanInteractionSchema>;

export const WorkflowRunDetailsSchema = WorkflowRunSchema.extend({
  nodes: z.array(WorkflowNodeExecutionSchema),
  events: z.array(WorkflowRunEventSchema),
  interactions: z.array(WorkflowHumanInteractionSchema),
});
export type WorkflowRunDetails = z.infer<typeof WorkflowRunDetailsSchema>;
