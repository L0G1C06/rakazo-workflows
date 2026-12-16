import type { WorkflowDefinition, WorkflowEdge } from "@rakazo/contracts";
import { WorkflowDefinitionSchema } from "@rakazo/contracts";

const WORKFLOW_NODE_TYPES = ["trigger.manual"] as const;

export function validateWorkflowDefinition(value: unknown, publish = false): string[] {
  const parsed = WorkflowDefinitionSchema.safeParse(value);
  if (!parsed.success) return parsed.error.issues.map((issue) => issue.message);
  const definition = parsed.data;
  const issues: string[] = [];
  const nodes = new Map<string, WorkflowDefinition["nodes"][number]>();
  const edges = new Set<string>();
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();

  for (const node of definition.nodes) {
    if (nodes.has(node.id)) issues.push(`Duplicate node id: ${node.id}`);
    nodes.set(node.id, node);
    indegree.set(node.id, 0);
    if (publish && !WORKFLOW_NODE_TYPES.includes(node.type as (typeof WORKFLOW_NODE_TYPES)[number]))
      issues.push(`Unsupported node type: ${node.type}`);
    if (publish && node.type === "trigger.manual" && Object.keys(node.config).length > 0)
      issues.push("Manual Trigger does not accept configuration");
  }

  for (const edge of definition.edges) {
    if (edges.has(edge.id)) issues.push(`Duplicate edge id: ${edge.id}`);
    edges.add(edge.id);
    if (!nodes.has(edge.source)) issues.push(`Edge ${edge.id} has an unknown source node`);
    if (!nodes.has(edge.target)) issues.push(`Edge ${edge.id} has an unknown target node`);
    if (edge.source === edge.target) issues.push(`Edge ${edge.id} connects a node to itself`);
    if (nodes.has(edge.source) && nodes.has(edge.target) && edge.source !== edge.target) {
      outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.target]);
      indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
    }
  }

  if (publish && definition.nodes.length === 0)
    issues.push("Add at least one node before publishing");
  if (publish && !definition.nodes.some((node) => node.type === "trigger.manual"))
    issues.push("Add a Manual Trigger before publishing");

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
