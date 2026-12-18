import type { WorkflowDefinition, WorkflowEdge, WorkflowNode } from "@rakazo/contracts";
import {
  LEGACY_WORKFLOW_COMMAND_NODE_TYPES,
  WorkflowDefinitionSchema,
  workflowNodePorts,
} from "@rakazo/contracts";
import { Cron } from "croner";

const TRIGGER_TYPES = new Set([
  "trigger.manual",
  "trigger.webhook",
  "trigger.schedule",
  "trigger.git_event",
]);
const PUBLISHABLE_NODE_TYPES = new Set([
  "trigger.manual",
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
]);
const REMOVED_COMMAND_NODE_TYPES = new Set<string>(LEGACY_WORKFLOW_COMMAND_NODE_TYPES);

export function validateWorkflowDefinition(value: unknown, requireComplete = false): string[] {
  const parsed = WorkflowDefinitionSchema.safeParse(value);
  if (!parsed.success) return parsed.error.issues.map((issue) => issue.message);
  const definition = parsed.data;
  const issues: string[] = [];
  const nodes = new Map<string, WorkflowNode>();
  const edgeIds = new Set<string>();
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();

  for (const node of definition.nodes) {
    if (nodes.has(node.id)) issues.push("Workflow has duplicate node IDs");
    nodes.set(node.id, node);
    indegree.set(node.id, 0);
    if (REMOVED_COMMAND_NODE_TYPES.has(node.type))
      issues.push(
        "Workflow contains removed command nodes; remove them before saving or publishing",
      );
    if (requireComplete) validateNodeConfiguration(node, issues);
  }

  for (const edge of definition.edges) {
    if (edgeIds.has(edge.id)) issues.push("Workflow has duplicate connection IDs");
    edgeIds.add(edge.id);
    const source = nodes.get(edge.source);
    const target = nodes.get(edge.target);
    if (!source) issues.push("A connection references a source node that does not exist");
    if (!target) issues.push("A connection references a target node that does not exist");
    if (edge.source === edge.target) issues.push("A node cannot connect to itself");

    if (source && target && source.id !== target.id) {
      const sourcePorts = workflowNodePorts(source).outputs;
      const targetPorts = workflowNodePorts(target).inputs;
      const sourcePort =
        edge.sourcePort ?? (sourcePorts.length === 1 ? sourcePorts[0]?.id : undefined);
      const targetPort =
        edge.targetPort ?? (targetPorts.length === 1 ? targetPorts[0]?.id : undefined);
      if (!sourcePort || !sourcePorts.some((port) => port.id === sourcePort))
        issues.push("A connection uses an output that does not exist on its source node");
      if (!targetPort || !targetPorts.some((port) => port.id === targetPort))
        issues.push("A connection uses an input that does not exist on its target node");
      outgoing.set(source.id, [...(outgoing.get(source.id) ?? []), target.id]);
      indegree.set(target.id, (indegree.get(target.id) ?? 0) + 1);
    }
  }

  if (requireComplete && definition.nodes.length === 0)
    issues.push("Add at least one node before publishing");
  if (requireComplete && !definition.nodes.some((node) => TRIGGER_TYPES.has(node.type)))
    issues.push("Add a trigger before publishing");
  if (
    requireComplete &&
    definition.nodes.some(
      (node) =>
        !PUBLISHABLE_NODE_TYPES.has(node.type) && !REMOVED_COMMAND_NODE_TYPES.has(node.type),
    )
  )
    issues.push("Workflow contains nodes without execution support");

  const ready = [...indegree].filter(([, count]) => count === 0).map(([id]) => id);
  let visited = 0;
  while (ready.length > 0) {
    const id = ready.pop()!;
    visited += 1;
    for (const target of outgoing.get(id) ?? []) {
      const next = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, next);
      if (next === 0) ready.push(target);
    }
  }
  if (visited !== nodes.size) issues.push("Workflow contains a cycle");
  return [...new Set(issues)];
}

function validateNodeConfiguration(node: WorkflowNode, issues: string[]) {
  switch (node.type) {
    case "trigger.manual":
    case "trigger.git_event":
    case "logic.parallel":
    case "logic.merge":
    case "logic.wait":
    case "executor.shell_command":
    case "executor.docker_build":
    case "executor.test_runner":
      return;
    case "trigger.webhook":
      if (!/^\/[A-Za-z0-9/_-]+$/.test(node.config.path))
        issues.push("Webhook Trigger needs a path beginning with /");
      return;
    case "trigger.schedule": {
      if (!node.config.cron.trim()) {
        issues.push("Schedule Trigger needs a cron expression");
        return;
      }
      try {
        if (node.config.cron.trim().split(/\s+/).length !== 5)
          throw new Error("Cron expressions must contain five fields");
        new Intl.DateTimeFormat("en-US", { timeZone: node.config.timezone });
        new Cron(node.config.cron, { paused: true, utcOffset: 0 });
      } catch {
        issues.push("Schedule Trigger needs a valid five-field cron expression and time zone");
      }
      return;
    }
    case "agent.rakazo":
      if (!node.config.agentId) issues.push("Rakazo Agent needs an agent");
      return;
    case "agent.rakazo_chief":
      return;
    case "agent.specialized_bot":
      if (!node.config.botId) issues.push("Specialized Bot needs a bot");
      return;
    case "executor.http_request": {
      try {
        const url = new URL(node.config.url);
        if (url.protocol !== "http:" && url.protocol !== "https:")
          throw new Error("Unsupported URL scheme");
      } catch {
        issues.push("HTTP Request needs a valid HTTP or HTTPS URL");
      }
      return;
    }
    case "logic.if_else":
      if (!node.config.expression.trim()) issues.push("If / Else needs an expression");
      return;
    case "logic.switch": {
      if (!node.config.expression.trim()) issues.push("Switch needs an expression");
      const cases = node.config.caseValues
        .split("\n")
        .map((value) => value.trim())
        .filter(Boolean);
      if (!cases.length) issues.push("Switch needs at least one case value");
      if (new Set(cases).size !== cases.length) issues.push("Switch case values must be unique");
      return;
    }
    case "logic.transform":
      if (Object.keys(node.config.mapping).length === 0)
        issues.push("Transform needs at least one output field");
      return;
    case "human.approval":
      if (!node.config.message.trim()) issues.push("Approval needs a message");
      return;
    case "human.user_input":
      if (!node.config.description.trim() && !node.config.prompt?.trim())
        issues.push("User Input needs a description");
      if (node.config.fields.length === 0 && !node.config.prompt?.trim())
        issues.push("User Input needs at least one field");
      if (new Set(node.config.fields.map((field) => field.id)).size !== node.config.fields.length)
        issues.push("User Input field IDs must be unique");
      for (const field of node.config.fields) {
        if (field.type.endsWith("select") && field.options.length === 0)
          issues.push(`User Input field ${field.label} needs options`);
        if (new Set(field.options).size !== field.options.length)
          issues.push(`User Input field ${field.label} has duplicate options`);
        if (field.min !== undefined && field.max !== undefined && field.min > field.max)
          issues.push(`User Input field ${field.label} has an invalid range`);
      }
      return;
    case "human.review":
      if (!node.config.instructions.trim()) issues.push("Review needs instructions");
  }
}

export function workflowDefinitionNodesInOrder(definition: WorkflowDefinition): string[] {
  const outgoing = new Map<string, string[]>();
  const indegree = new Map(definition.nodes.map(({ id }) => [id, 0]));
  for (const edge of definition.edges as WorkflowEdge[]) {
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.target]);
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
  }
  const ready = [...indegree].filter(([, count]) => count === 0).map(([id]) => id);
  const ordered: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    ordered.push(id);
    for (const target of outgoing.get(id) ?? []) {
      const next = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, next);
      if (next === 0) ready.push(target);
    }
  }
  return ordered;
}
