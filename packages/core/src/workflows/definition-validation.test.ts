import { WORKFLOW_NODE_TYPES, WorkflowDefinitionSchema } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  validateWorkflowDefinition,
  workflowDefinitionNodesInOrder,
} from "./definition-validation.js";

const definition = WorkflowDefinitionSchema.parse({
  schemaVersion: 1,
  nodes: [
    { id: "trigger", type: "trigger.manual", config: {} },
    { id: "branch", type: "logic.if_else", config: { expression: "ready" } },
    { id: "finish", type: "human.review", config: { instructions: "Review" } },
  ],
  edges: [
    {
      id: "start-branch",
      source: "trigger",
      sourcePort: "out",
      target: "branch",
      targetPort: "in",
    },
    {
      id: "branch-finish",
      source: "branch",
      sourcePort: "true",
      target: "finish",
      targetPort: "in",
    },
  ],
});

describe("validateWorkflowDefinition", () => {
  it("accepts publishable node types from every library category in a saved draft", () => {
    const allTypes = WorkflowDefinitionSchema.parse({
      schemaVersion: 1,
      nodes: WORKFLOW_NODE_TYPES.filter(
        (type) => !["trigger.webhook", "trigger.schedule", "trigger.git_event"].includes(type),
      ).map((type, index) => ({ id: `node-${index}`, type, config: {} })),
      edges: [],
    });

    expect(validateWorkflowDefinition(allTypes)).toEqual([]);
    expect(validateWorkflowDefinition(allTypes, true)).not.toContain(
      "Workflow contains nodes without execution support",
    );
  });

  it("keeps publication available for the existing Manual Trigger workflow", () => {
    expect(
      validateWorkflowDefinition(
        {
          schemaVersion: 1,
          nodes: [{ id: "manual", type: "trigger.manual", config: {} }],
          edges: [],
        },
        true,
      ),
    ).toEqual([]);
  });

  it("allows publishing only node types with an execution implementation", () => {
    const supported = WorkflowDefinitionSchema.parse({
      schemaVersion: 1,
      nodes: [
        { id: "manual", type: "trigger.manual", config: {} },
        {
          id: "request",
          type: "executor.http_request",
          config: { method: "GET", url: "https://example.com" },
        },
        { id: "condition", type: "logic.if_else", config: { expression: "true" } },
        {
          id: "switch",
          type: "logic.switch",
          config: { expression: "{{inputs.action}}", caseValues: "build" },
        },
        { id: "parallel", type: "logic.parallel", config: { branches: 2 } },
        { id: "merge", type: "logic.merge", config: { mode: "wait_all" } },
        { id: "wait", type: "logic.wait", config: { durationSeconds: 1 } },
        {
          id: "approval",
          type: "human.approval",
          config: { message: "Approve release" },
        },
        {
          id: "input",
          type: "human.user_input",
          config: {
            description: "Select a region",
            fields: [
              {
                id: "region",
                label: "Region",
                type: "single_select",
                options: ["east", "west"],
              },
            ],
          },
        },
        { id: "review", type: "human.review", config: { instructions: "Review changes" } },
      ],
      edges: [],
    });
    expect(validateWorkflowDefinition(supported, true)).toEqual([]);

    const agentNodes = WorkflowDefinitionSchema.parse({
      schemaVersion: 1,
      nodes: [
        { id: "manual", type: "trigger.manual", config: {} },
        {
          id: "agent",
          type: "agent.rakazo",
          config: { agentId: "agent-id", instructions: "Review this change" },
        },
        { id: "chief", type: "agent.rakazo_chief", config: { instructions: "Coordinate" } },
        {
          id: "specialist",
          type: "agent.specialized_bot",
          config: { botId: "bot-id", instructions: "Run specialized review" },
        },
      ],
      edges: [],
    });
    expect(validateWorkflowDefinition(agentNodes, true)).toEqual([]);

    const unsupported = WorkflowDefinitionSchema.parse({
      schemaVersion: 1,
      nodes: [
        { id: "manual", type: "trigger.manual", config: {} },
        {
          id: "schedule",
          type: "trigger.schedule",
          config: { cron: "0 0 * * *", timezone: "UTC" },
        },
      ],
      edges: [],
    });
    expect(validateWorkflowDefinition(unsupported, true)).toContain(
      "Workflow contains nodes without execution support",
    );
  });

  it("rejects malformed node configuration and unknown configuration keys", () => {
    expect(
      validateWorkflowDefinition({
        schemaVersion: 1,
        nodes: [
          { id: "trigger", type: "trigger.manual", config: {} },
          { id: "request", type: "executor.http_request", config: { timeoutSeconds: 0 } },
        ],
        edges: [],
      }),
    ).not.toEqual([]);
    expect(
      validateWorkflowDefinition({
        schemaVersion: 1,
        nodes: [{ id: "trigger", type: "trigger.manual", config: { shell: "unsafe" } }],
        edges: [],
      }),
    ).not.toEqual([]);
  });

  it("reports incomplete settings and requires a trigger before publication", () => {
    const issues = validateWorkflowDefinition(
      {
        schemaVersion: 1,
        nodes: [
          { id: "webhook", type: "trigger.webhook", config: {} },
          { id: "condition", type: "logic.if_else", config: {} },
        ],
        edges: [],
      },
      true,
    );

    expect(issues).toContain("Webhook Trigger needs a path beginning with /");
    expect(issues).toContain("If / Else needs an expression");
  });

  it("rejects cyclic graphs, missing nodes and invalid ports", () => {
    expect(
      validateWorkflowDefinition({
        ...definition,
        edges: [
          ...definition.edges,
          { id: "cycle", source: "finish", sourcePort: "out", target: "branch", targetPort: "in" },
          {
            id: "missing",
            source: "trigger",
            sourcePort: "out",
            target: "absent",
            targetPort: "in",
          },
          {
            id: "bad-port",
            source: "trigger",
            sourcePort: "false",
            target: "finish",
            targetPort: "in",
          },
        ],
      }),
    ).toEqual(
      expect.arrayContaining([
        "A connection references a target node that does not exist",
        "A connection uses an output that does not exist on its source node",
        "Workflow contains a cycle",
      ]),
    );
  });
});

it("returns a topological order for persisted node runs", () => {
  expect(workflowDefinitionNodesInOrder(definition)).toEqual(["trigger", "branch", "finish"]);
});
