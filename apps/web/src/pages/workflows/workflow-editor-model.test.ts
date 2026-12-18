import type { WorkflowDefinition, WorkflowLayout } from "@rakazo/contracts";
import { expect, it } from "vitest";
import {
  canConnectWithoutCycle,
  canConnectWorkflowNodes,
  canvasEdges,
  canvasNodes,
  editorStateFromCanvas,
  removeWorkflowEditorSelection,
  workflowNodeSelectionAfterClick,
} from "./workflow-editor-model";

const definition: WorkflowDefinition = {
  schemaVersion: 1,
  nodes: [
    {
      id: "trigger",
      type: "trigger.manual",
      name: "Start build",
      description: "Begin the pipeline",
      config: {},
    },
    { id: "next", type: "trigger.manual", config: {} },
  ],
  edges: [{ id: "edge-one", source: "trigger", target: "next", sourcePort: "out" }],
};

const layout: WorkflowLayout = {
  nodes: {
    trigger: { x: 24, y: 48 },
    next: { x: 300, y: 48 },
  },
  viewport: { x: 12, y: -4, zoom: 1.25 },
};

it("round-trips workflow semantics and saved layout without canvas-only state", () => {
  const nodes = canvasNodes(definition, layout, new Set(["next"]));
  const edges = canvasEdges(definition, new Set(["edge-one"]));
  const restored = editorStateFromCanvas(nodes, edges, layout);

  expect(restored).toEqual({ definition, layout });
});

it("prevents self connections, duplicate edges, and cycles while allowing a DAG", () => {
  const existing = [
    { source: "first", target: "second" },
    { source: "second", target: "third" },
  ];

  expect(canConnectWithoutCycle(existing, "third", "first")).toBe(false);
  expect(canConnectWithoutCycle(existing, "first", "first")).toBe(false);
  expect(canConnectWithoutCycle(existing, "first", "second")).toBe(false);
  expect(canConnectWithoutCycle(existing, "first", "third")).toBe(true);
});

it("checks node-specific ports before accepting a connection", () => {
  const graph: WorkflowDefinition = {
    schemaVersion: 1,
    nodes: [
      { id: "trigger", type: "trigger.manual", config: {} },
      { id: "branch", type: "logic.if_else", config: { expression: "ready" } },
      {
        id: "approval",
        type: "human.approval",
        config: {
          title: "Approval required",
          message: "Review?",
          instructions: "",
          context: "",
          criteria: "",
          requiredApprovals: 1,
          approverPolicy: "space_members",
          onReject: "continue",
        },
      },
    ],
    edges: [
      {
        id: "start-branch",
        source: "trigger",
        sourcePort: "out",
        target: "branch",
        targetPort: "in",
      },
    ],
  };

  expect(
    canConnectWorkflowNodes(graph, {
      source: "branch",
      sourceHandle: "false",
      target: "approval",
      targetHandle: "in",
    }),
  ).toBe(true);
  expect(
    canConnectWorkflowNodes(graph, {
      source: "branch",
      sourceHandle: "missing",
      target: "approval",
      targetHandle: "in",
    }),
  ).toBe(false);
  expect(
    canConnectWorkflowNodes(graph, {
      source: "approval",
      sourceHandle: "out",
      target: "trigger",
      targetHandle: "in",
    }),
  ).toBe(false);
  expect(
    canConnectWorkflowNodes(graph, {
      source: "approval",
      sourceHandle: "out",
      target: "trigger",
      targetHandle: null,
    }),
  ).toBe(false);
});

it("adds and toggles nodes when Shift extends the selection", () => {
  expect(workflowNodeSelectionAfterClick(["first"], "second", true)).toEqual(["first", "second"]);
  expect(workflowNodeSelectionAfterClick(["first", "second"], "first", true)).toEqual(["second"]);
  expect(workflowNodeSelectionAfterClick(["first", "second"], "third", false)).toEqual(["third"]);
});

it("removes a selected connection while keeping its nodes and layout", () => {
  const state = { definition, layout };

  expect(removeWorkflowEditorSelection(state, [], ["edge-one"])).toEqual({
    definition: { ...definition, edges: [] },
    layout,
  });
});
