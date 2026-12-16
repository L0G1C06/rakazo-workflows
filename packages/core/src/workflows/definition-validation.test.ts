import { describe, expect, it } from "vitest";
import {
  validateWorkflowDefinition,
  workflowDefinitionNodesInOrder,
} from "./definition-validation.js";

const definition = {
  schemaVersion: 1 as const,
  nodes: [
    { id: "trigger", type: "trigger.manual", config: {} },
    { id: "first", type: "logic.future", config: {} },
    { id: "second", type: "logic.future", config: {} },
  ],
  edges: [
    { id: "a", source: "trigger", target: "first" },
    { id: "b", source: "first", target: "second" },
  ],
};

describe("validateWorkflowDefinition", () => {
  it("accepts structurally valid drafts with node types planned for later phases", () => {
    expect(validateWorkflowDefinition(definition)).toEqual([]);
  });

  it("rejects cyclic graphs and references to missing nodes", () => {
    expect(
      validateWorkflowDefinition({
        ...definition,
        edges: [
          ...definition.edges,
          { id: "c", source: "second", target: "first" },
          { id: "missing", source: "trigger", target: "absent" },
        ],
      }),
    ).toEqual(
      expect.arrayContaining([
        "Edge missing has an unknown target node",
        "Workflow contains a cycle",
      ]),
    );
  });

  it("limits publication to node handlers implemented in this phase", () => {
    expect(validateWorkflowDefinition(definition, true)).toContain(
      "Unsupported node type: logic.future",
    );
  });
});

it("returns a topological order for persisted node runs", () => {
  expect(workflowDefinitionNodesInOrder(definition)).toEqual(["trigger", "first", "second"]);
});
