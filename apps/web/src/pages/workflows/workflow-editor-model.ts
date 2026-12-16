import type {
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowLayout,
  WorkflowNodeExecution,
} from "@rakazo/contracts";
import { workflowNodePorts } from "@rakazo/contracts";
import type { Edge, Node, Viewport } from "@xyflow/react";

export const WORKFLOW_CANVAS_NODE = "workflow";

type WorkflowCanvasNodeData = {
  workflowNode: WorkflowDefinition["nodes"][number];
  executionStatus?: WorkflowNodeExecution["status"];
};

export type WorkflowCanvasNode = Node<WorkflowCanvasNodeData, typeof WORKFLOW_CANVAS_NODE>;
export type WorkflowCanvasEdge = Edge;

export type WorkflowEditorState = {
  definition: WorkflowDefinition;
  layout: WorkflowLayout;
};

export type WorkflowEditorDraftData = {
  name: string;
  description: string;
  definition: WorkflowDefinition;
  layout: WorkflowLayout;
};

export function workflowNodeSelectionAfterClick(
  selectedIds: readonly string[],
  clickedId: string,
  extendSelection: boolean,
): string[] {
  if (!extendSelection) return [clickedId];
  return selectedIds.includes(clickedId)
    ? selectedIds.filter((id) => id !== clickedId)
    : [...selectedIds, clickedId];
}

export function removeWorkflowEditorSelection(
  state: WorkflowEditorState,
  selectedNodeIds: readonly string[],
  selectedEdgeIds: readonly string[],
): WorkflowEditorState {
  const removedNodes = new Set(selectedNodeIds);
  const removedEdges = new Set(selectedEdgeIds);
  return {
    definition: {
      ...state.definition,
      nodes: state.definition.nodes.filter((node) => !removedNodes.has(node.id)),
      edges: state.definition.edges.filter(
        (edge) =>
          !removedEdges.has(edge.id) &&
          !removedNodes.has(edge.source) &&
          !removedNodes.has(edge.target),
      ),
    },
    layout: {
      ...state.layout,
      nodes: Object.fromEntries(
        Object.entries(state.layout.nodes).filter(([id]) => !removedNodes.has(id)),
      ),
    },
  };
}

export function canvasNodes(
  definition: WorkflowDefinition,
  layout: WorkflowLayout,
  selectedIds: ReadonlySet<string> = new Set(),
  executionStates: ReadonlyMap<string, WorkflowNodeExecution["status"]> = new Map(),
): WorkflowCanvasNode[] {
  return definition.nodes.map((workflowNode, index) => ({
    id: workflowNode.id,
    type: WORKFLOW_CANVAS_NODE,
    position: layout.nodes[workflowNode.id] ?? {
      x: 80 + (index % 4) * 260,
      y: 72 + Math.floor(index / 4) * 150,
    },
    selected: selectedIds.has(workflowNode.id),
    data: {
      workflowNode,
      ...(executionStates.has(workflowNode.id)
        ? { executionStatus: executionStates.get(workflowNode.id) }
        : {}),
    },
  }));
}

export function canvasEdges(
  definition: WorkflowDefinition,
  selectedIds: ReadonlySet<string> = new Set(),
): WorkflowCanvasEdge[] {
  return definition.edges.map((workflowEdge) => ({
    id: workflowEdge.id,
    source: workflowEdge.source,
    target: workflowEdge.target,
    sourceHandle: workflowEdge.sourcePort,
    targetHandle: workflowEdge.targetPort,
    selected: selectedIds.has(workflowEdge.id),
    type: "smoothstep",
  }));
}

export function editorStateFromCanvas(
  nodes: WorkflowCanvasNode[],
  edges: WorkflowCanvasEdge[],
  previousLayout: WorkflowLayout,
  viewport?: Viewport,
): WorkflowEditorState {
  const definition: WorkflowDefinition = {
    schemaVersion: 1,
    nodes: nodes.map(({ id, data }) => ({ ...data.workflowNode, id })),
    edges: edges.map(
      ({ id, source, target, sourceHandle, targetHandle }): WorkflowEdge => ({
        id,
        source,
        target,
        ...(sourceHandle ? { sourcePort: sourceHandle } : {}),
        ...(targetHandle ? { targetPort: targetHandle } : {}),
      }),
    ),
  };
  const layout: WorkflowLayout = {
    nodes: Object.fromEntries(nodes.map(({ id, position }) => [id, position])),
    ...(viewport
      ? { viewport: { x: viewport.x, y: viewport.y, zoom: viewport.zoom } }
      : previousLayout.viewport
        ? { viewport: previousLayout.viewport }
        : {}),
  };
  return { definition, layout };
}

export function canConnectWithoutCycle(
  edges: readonly Pick<WorkflowEdge, "source" | "target" | "sourcePort" | "targetPort">[],
  source: string | null | undefined,
  target: string | null | undefined,
  sourcePort?: string | null,
  targetPort?: string | null,
): boolean {
  if (!source || !target || source === target) return false;
  if (
    edges.some(
      (edge) =>
        edge.source === source &&
        edge.target === target &&
        edge.sourcePort === (sourcePort ?? undefined) &&
        edge.targetPort === (targetPort ?? undefined),
    )
  )
    return false;

  const outgoing = new Map<string, string[]>();
  for (const edge of edges)
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.target]);
  const pending = [target];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current === source) return false;
    if (visited.has(current)) continue;
    visited.add(current);
    pending.push(...(outgoing.get(current) ?? []));
  }
  return true;
}

export function canConnectWorkflowNodes(
  definition: WorkflowDefinition,
  connection: {
    source: string | null;
    target: string | null;
    sourceHandle?: string | null;
    targetHandle?: string | null;
  },
) {
  const source = definition.nodes.find((node) => node.id === connection.source);
  const target = definition.nodes.find((node) => node.id === connection.target);
  if (!source || !target) return false;
  const sourcePorts = workflowNodePorts(source).outputs;
  const targetPorts = workflowNodePorts(target).inputs;
  const sourcePort =
    connection.sourceHandle ?? (sourcePorts.length === 1 ? sourcePorts[0]?.id : undefined);
  const targetPort =
    connection.targetHandle ?? (targetPorts.length === 1 ? targetPorts[0]?.id : undefined);
  if (!sourcePort || !sourcePorts.some((port) => port.id === sourcePort)) return false;
  if (!targetPort || !targetPorts.some((port) => port.id === targetPort)) return false;
  return canConnectWithoutCycle(definition.edges, source.id, target.id, sourcePort, targetPort);
}
