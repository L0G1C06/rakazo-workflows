import { Trans } from "@lingui/react/macro";
import type {
  WorkflowNodeConfigMap,
  WorkflowNodeLibraryType,
  WorkflowNodeType,
} from "@rakazo/contracts";
import type { LucideIcon } from "lucide-react";
import {
  Bot,
  CalendarClock,
  CheckCircle2,
  CircleHelp,
  GitBranch,
  GitFork,
  GitMerge,
  Globe,
  MousePointer2,
  ScanEye,
  Split,
  Timer,
  UserRoundCheck,
  WandSparkles,
  Webhook,
} from "lucide-react";

export const WORKFLOW_NODE_CATEGORIES = [
  "Triggers",
  "AI Agents",
  "Executors",
  "Logic",
  "Human Interaction",
] as const;

export type WorkflowNodeCategory = (typeof WORKFLOW_NODE_CATEGORIES)[number];
type WorkflowNodeFieldControl =
  | "text"
  | "textarea"
  | "number"
  | "select"
  | "checkbox"
  | "bot"
  | "json";

type WorkflowNodeField<K extends WorkflowNodeLibraryType> = {
  key: Extract<keyof WorkflowNodeConfigMap[K], string>;
  control: WorkflowNodeFieldControl;
  options?: readonly { value: string; label: string }[];
  min?: number;
  max?: number;
};

type WorkflowNodeDefinition<K extends WorkflowNodeLibraryType> = {
  type: K;
  category: WorkflowNodeCategory;
  label: string;
  icon: LucideIcon;
  defaultConfig: WorkflowNodeConfigMap[K];
  fields: readonly WorkflowNodeField<K>[];
};

function defineNode<K extends WorkflowNodeLibraryType>(definition: WorkflowNodeDefinition<K>) {
  return definition;
}

export const WORKFLOW_NODE_REGISTRY = {
  "trigger.manual": defineNode({
    type: "trigger.manual",
    category: "Triggers",
    label: "Manual Trigger",
    icon: MousePointer2,
    defaultConfig: {},
    fields: [],
  }),
  "trigger.webhook": defineNode({
    type: "trigger.webhook",
    category: "Triggers",
    label: "Webhook Trigger",
    icon: Webhook,
    defaultConfig: { method: "POST", path: "" },
    fields: [
      {
        key: "method",
        control: "select",
        options: ["GET", "POST", "PUT", "PATCH"].map((value) => ({ value, label: value })),
      },
      { key: "path", control: "text" },
    ],
  }),
  "trigger.schedule": defineNode({
    type: "trigger.schedule",
    category: "Triggers",
    label: "Schedule Trigger",
    icon: CalendarClock,
    defaultConfig: { cron: "", timezone: "UTC" },
    fields: [
      { key: "cron", control: "text" },
      { key: "timezone", control: "text" },
    ],
  }),
  "trigger.git_event": defineNode({
    type: "trigger.git_event",
    category: "Triggers",
    label: "Git Event Trigger",
    icon: GitBranch,
    defaultConfig: { event: "push", branch: "" },
    fields: [
      {
        key: "event",
        control: "select",
        options: [
          { value: "push", label: "Push" },
          { value: "pull_request", label: "Pull request" },
          { value: "issue", label: "Issue" },
          { value: "release", label: "Release" },
        ],
      },
      { key: "branch", control: "text" },
    ],
  }),
  "agent.rakazo": defineNode({
    type: "agent.rakazo",
    category: "AI Agents",
    label: "Rakazo Agent",
    icon: Bot,
    defaultConfig: {
      instructions: "",
      context: "",
      inputMapping: {},
      responseFormat: "text",
    },
    fields: [
      { key: "agentId", control: "bot" },
      { key: "instructions", control: "textarea" },
      { key: "context", control: "textarea" },
      {
        key: "responseFormat",
        control: "select",
        options: [
          { value: "text", label: "Text" },
          { value: "json", label: "JSON" },
        ],
      },
    ],
  }),
  "agent.rakazo_chief": defineNode({
    type: "agent.rakazo_chief",
    category: "AI Agents",
    label: "Rakazo Chief",
    icon: UserRoundCheck,
    defaultConfig: {
      instructions: "",
      context: "",
      inputMapping: {},
      responseFormat: "text",
    },
    fields: [
      { key: "instructions", control: "textarea" },
      { key: "context", control: "textarea" },
      {
        key: "responseFormat",
        control: "select",
        options: [
          { value: "text", label: "Text" },
          { value: "json", label: "JSON" },
        ],
      },
    ],
  }),
  "agent.specialized_bot": defineNode({
    type: "agent.specialized_bot",
    category: "AI Agents",
    label: "Specialized Bot",
    icon: Bot,
    defaultConfig: {
      instructions: "",
      context: "",
      inputMapping: {},
      responseFormat: "text",
    },
    fields: [
      { key: "botId", control: "bot" },
      { key: "instructions", control: "textarea" },
      { key: "context", control: "textarea" },
      { key: "inputMapping", control: "json" },
      {
        key: "responseFormat",
        control: "select",
        options: [
          { value: "text", label: "Text" },
          { value: "json", label: "JSON" },
        ],
      },
    ],
  }),
  "executor.http_request": defineNode({
    type: "executor.http_request",
    category: "Executors",
    label: "HTTP Request",
    icon: Globe,
    defaultConfig: { method: "GET", url: "", headers: {}, query: {}, timeoutSeconds: 30 },
    fields: [
      {
        key: "method",
        control: "select",
        options: ["GET", "POST", "PUT", "PATCH", "DELETE"].map((value) => ({
          value,
          label: value,
        })),
      },
      { key: "url", control: "text" },
      { key: "headers", control: "json" },
      { key: "query", control: "json" },
      { key: "body", control: "json" },
      { key: "timeoutSeconds", control: "number", min: 1, max: 300 },
    ],
  }),
  "logic.if_else": defineNode({
    type: "logic.if_else",
    category: "Logic",
    label: "If / Else",
    icon: GitFork,
    defaultConfig: { expression: "" },
    fields: [{ key: "expression", control: "textarea" }],
  }),
  "logic.switch": defineNode({
    type: "logic.switch",
    category: "Logic",
    label: "Switch",
    icon: Split,
    defaultConfig: { expression: "", caseValues: "" },
    fields: [
      { key: "expression", control: "textarea" },
      { key: "caseValues", control: "textarea" },
    ],
  }),
  "logic.transform": defineNode({
    type: "logic.transform",
    category: "Logic",
    label: "Transform",
    icon: WandSparkles,
    defaultConfig: { mapping: {} },
    fields: [{ key: "mapping", control: "json" }],
  }),
  "logic.parallel": defineNode({
    type: "logic.parallel",
    category: "Logic",
    label: "Parallel",
    icon: GitBranch,
    defaultConfig: { branches: 2 },
    fields: [{ key: "branches", control: "number", min: 2, max: 8 }],
  }),
  "logic.merge": defineNode({
    type: "logic.merge",
    category: "Logic",
    label: "Merge",
    icon: GitMerge,
    defaultConfig: { mode: "wait_all" },
    fields: [
      {
        key: "mode",
        control: "select",
        options: [
          { value: "wait_all", label: "Wait for all" },
          { value: "first_complete", label: "First complete" },
        ],
      },
    ],
  }),
  "logic.wait": defineNode({
    type: "logic.wait",
    category: "Logic",
    label: "Wait",
    icon: Timer,
    defaultConfig: { durationSeconds: 60 },
    fields: [{ key: "durationSeconds", control: "number", min: 1, max: 86400 }],
  }),
  "human.approval": defineNode({
    type: "human.approval",
    category: "Human Interaction",
    label: "Approval",
    icon: CheckCircle2,
    defaultConfig: {
      title: "Approval required",
      message: "",
      instructions: "",
      context: "",
      criteria: "",
      requiredApprovals: 1,
      approverPolicy: "space_members",
      onReject: "continue",
    },
    fields: [
      { key: "title", control: "text" },
      { key: "message", control: "textarea" },
      { key: "instructions", control: "textarea" },
      { key: "context", control: "textarea" },
      { key: "criteria", control: "textarea" },
      { key: "requiredApprovals", control: "number", min: 1, max: 20 },
      {
        key: "approverPolicy",
        control: "select",
        options: [
          { value: "space_members", label: "Space members" },
          { value: "space_owners", label: "Space owners" },
        ],
      },
      {
        key: "onReject",
        control: "select",
        options: [
          { value: "continue", label: "Continue on rejection" },
          { value: "fail", label: "Fail execution on rejection" },
        ],
      },
      { key: "timeoutSeconds", control: "number", min: 1, max: 2592000 },
    ],
  }),
  "human.user_input": defineNode({
    type: "human.user_input",
    category: "Human Interaction",
    label: "User Input",
    icon: CircleHelp,
    defaultConfig: {
      title: "Information needed",
      description: "",
      instructions: "",
      fields: [
        {
          id: "answer",
          label: "Answer",
          type: "short_text",
          description: "",
          required: true,
          options: [],
        },
      ],
    },
    fields: [
      { key: "title", control: "text" },
      { key: "description", control: "textarea" },
      { key: "instructions", control: "textarea" },
      { key: "fields", control: "json" },
      { key: "timeoutSeconds", control: "number", min: 1, max: 2592000 },
    ],
  }),
  "human.review": defineNode({
    type: "human.review",
    category: "Human Interaction",
    label: "Review",
    icon: ScanEye,
    defaultConfig: { title: "Review required", instructions: "", context: "" },
    fields: [
      { key: "title", control: "text" },
      { key: "instructions", control: "textarea" },
      { key: "context", control: "textarea" },
      { key: "timeoutSeconds", control: "number", min: 1, max: 2592000 },
    ],
  }),
} satisfies { [K in WorkflowNodeLibraryType]: WorkflowNodeDefinition<K> };

export function getWorkflowNodeDefinition(type: WorkflowNodeType) {
  return Object.hasOwn(WORKFLOW_NODE_REGISTRY, type)
    ? WORKFLOW_NODE_REGISTRY[type as WorkflowNodeLibraryType]
    : undefined;
}

export function getWorkflowNodeLabel(type: WorkflowNodeType) {
  switch (type) {
    case "trigger.manual":
      return <Trans>Manual Trigger</Trans>;
    case "trigger.webhook":
      return <Trans>Webhook Trigger</Trans>;
    case "trigger.schedule":
      return <Trans>Schedule Trigger</Trans>;
    case "trigger.git_event":
      return <Trans>Git Event Trigger</Trans>;
    case "agent.rakazo":
      return <Trans>Rakazo Agent</Trans>;
    case "agent.rakazo_chief":
      return <Trans>Rakazo Chief</Trans>;
    case "agent.specialized_bot":
      return <Trans>Specialized Bot</Trans>;
    case "executor.http_request":
      return <Trans>HTTP Request</Trans>;
    case "executor.shell_command":
    case "executor.docker_build":
    case "executor.test_runner":
      return <Trans>Removed command node</Trans>;
    case "logic.if_else":
      return <Trans>If / Else</Trans>;
    case "logic.switch":
      return <Trans>Switch</Trans>;
    case "logic.transform":
      return <Trans>Transform</Trans>;
    case "logic.parallel":
      return <Trans>Parallel</Trans>;
    case "logic.merge":
      return <Trans>Merge</Trans>;
    case "logic.wait":
      return <Trans>Wait</Trans>;
    case "human.approval":
      return <Trans>Approval</Trans>;
    case "human.user_input":
      return <Trans>User Input</Trans>;
    case "human.review":
      return <Trans>Review</Trans>;
  }
}

export function getWorkflowNodeFieldLabel(type: WorkflowNodeType, key: string) {
  if (key === "context" && type === "human.review")
    return <Trans>Context shown to the reviewer</Trans>;
  if (key === "timeoutSeconds" && type.startsWith("human."))
    return <Trans>Expire after (seconds)</Trans>;
  switch (key) {
    case "method":
      return <Trans>Method</Trans>;
    case "path":
      return <Trans>Path</Trans>;
    case "cron":
      return <Trans>Cron expression</Trans>;
    case "timezone":
      return <Trans>Time zone</Trans>;
    case "event":
      return <Trans>Event</Trans>;
    case "branch":
      return <Trans>Branch</Trans>;
    case "agentId":
      return <Trans>Agent</Trans>;
    case "botId":
      return <Trans>Specialized bot</Trans>;
    case "context":
      return <Trans>Additional context</Trans>;
    case "inputMapping":
      return <Trans>Input mapping (JSON)</Trans>;
    case "responseFormat":
      return <Trans>Expected response</Trans>;
    case "url":
      return <Trans>URL</Trans>;
    case "headers":
      return <Trans>Headers (JSON)</Trans>;
    case "query":
      return <Trans>Query parameters (JSON)</Trans>;
    case "body":
      return <Trans>Request body (JSON)</Trans>;
    case "timeoutSeconds":
      return <Trans>Timeout in seconds</Trans>;
    case "expression":
      return <Trans>Expression</Trans>;
    case "caseValues":
      return <Trans>Case values, one per line</Trans>;
    case "mapping":
      return <Trans>Output mapping (JSON)</Trans>;
    case "branches":
      return <Trans>Number of branches</Trans>;
    case "mode":
      return <Trans>Merge strategy</Trans>;
    case "durationSeconds":
      return <Trans>Duration in seconds</Trans>;
    case "message":
      return <Trans>Approval message</Trans>;
    case "title":
      return <Trans>Title</Trans>;
    case "criteria":
      return <Trans>Approval criteria</Trans>;
    case "onReject":
      return <Trans>After rejection</Trans>;
    case "description":
      return <Trans>Description</Trans>;
    case "fields":
      return <Trans>Input fields (JSON)</Trans>;
    case "requiredApprovals":
      return <Trans>Required approvals</Trans>;
    case "approverPolicy":
      return <Trans>Who can approve</Trans>;
    case "prompt":
      return <Trans>Prompt</Trans>;
    case "variableName":
      return <Trans>Save answer as</Trans>;
    case "required":
      return <Trans>Required</Trans>;
    case "instructions":
      return type === "human.review" ? (
        <Trans>Review instructions</Trans>
      ) : (
        <Trans>Instructions</Trans>
      );
    default:
      return <Trans>Setting</Trans>;
  }
}
