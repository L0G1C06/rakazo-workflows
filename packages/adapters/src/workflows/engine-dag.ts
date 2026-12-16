import type { WorkflowDefinition, WorkflowNode } from "@rakazo/contracts";
import { ensureJsonObject } from "./engine-data.js";

export const TERMINAL_NODE_STATES = new Set(["COMPLETED", "FAILED", "SKIPPED", "CANCELLED"]);

function connectedPortIsActive(
  edge: WorkflowDefinition["edges"][number],
  nodeRun: {
    activePorts: unknown;
  },
) {
  const active = Array.isArray(nodeRun.activePorts) ? nodeRun.activePorts : [];
  return active.includes(edge.sourcePort ?? "out");
}

function ancestorsOf(nodeId: string, definition: WorkflowDefinition): Set<string> {
  const ancestors = new Set<string>();
  const parents = new Map<string, string[]>();
  for (const edge of definition.edges)
    parents.set(edge.target, [...(parents.get(edge.target) ?? []), edge.source]);
  const visit = (id: string) => {
    for (const parent of parents.get(id) ?? []) {
      if (ancestors.has(parent)) continue;
      ancestors.add(parent);
      visit(parent);
    }
  };
  visit(nodeId);
  return ancestors;
}

export function nodeRunInput(
  node: WorkflowNode,
  definition: WorkflowDefinition,
  runInput: Record<string, unknown>,
  nodeRuns: readonly {
    nodeId: string;
    status: string;
    output: unknown;
  }[],
): { input: Record<string, unknown>; predecessorOutputs: Map<string, Record<string, unknown>> } {
  const ancestors = ancestorsOf(node.id, definition);
  const completed = new Map(
    nodeRuns
      .filter((row) => ancestors.has(row.nodeId) && row.status === "COMPLETED")
      .map((row) => [row.nodeId, ensureJsonObject(row.output, "Node output")]),
  );
  return {
    input: { run: runInput, predecessors: Object.fromEntries(completed) },
    predecessorOutputs: completed,
  };
}

export function availableNodes(
  definition: WorkflowDefinition,
  nodeRuns: readonly {
    nodeId: string;
    status: string;
    activePorts: unknown;
    wakeAt: Date | null;
  }[],
  now: Date,
): { ready: string[]; skipped: string[] } {
  const byId = new Map(nodeRuns.map((nodeRun) => [nodeRun.nodeId, nodeRun]));
  const ready: string[] = [];
  const skipped: string[] = [];
  for (const node of definition.nodes) {
    const nodeRun = byId.get(node.id);
    if (!nodeRun || !["PENDING", "READY"].includes(nodeRun.status)) continue;
    if (nodeRun.wakeAt && nodeRun.wakeAt > now) continue;
    const incoming = definition.edges.filter((edge) => edge.target === node.id);
    if (incoming.length === 0) {
      ready.push(node.id);
      continue;
    }
    const parents = incoming.map((edge) => byId.get(edge.source)).filter(Boolean);
    if (node.type === "logic.merge" && node.config.mode === "first_complete") {
      const active = incoming.some((edge) => {
        const parent = byId.get(edge.source);
        return parent?.status === "COMPLETED" && connectedPortIsActive(edge, parent);
      });
      if (active) ready.push(node.id);
      else if (
        parents.length === incoming.length &&
        parents.every((parent) => parent !== undefined && TERMINAL_NODE_STATES.has(parent.status))
      )
        skipped.push(node.id);
      continue;
    }
    if (
      parents.length !== incoming.length ||
      !parents.every((parent) => parent !== undefined && TERMINAL_NODE_STATES.has(parent.status))
    )
      continue;
    const active = incoming.some((edge) => {
      const parent = byId.get(edge.source);
      return parent?.status === "COMPLETED" && connectedPortIsActive(edge, parent);
    });
    if (active) ready.push(node.id);
    else skipped.push(node.id);
  }
  return { ready, skipped };
}
