import { WorkflowDefinitionSchema } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { workflowAgentReferenceIssues } from "./workflow-agent-references.js";

const definition = WorkflowDefinitionSchema.parse({
  schemaVersion: 1,
  nodes: [
    { id: "agent", type: "agent.rakazo", config: { agentId: "bot-in-space" } },
    { id: "chief", type: "agent.rakazo_chief", config: { agentId: "bot-in-space" } },
    { id: "specialist", type: "agent.specialized_bot", config: { botId: "bot-outside-space" } },
  ],
  edges: [],
});

it("accepts only existing, active bot references in the workflow Space", async () => {
  let loaded = false;
  const availableAgents = async () => {
    loaded = true;
    return { botIds: new Set(["bot-in-space"]), chiefAvailable: true };
  };

  expect(await workflowAgentReferenceIssues(definition, availableAgents)).toEqual([
    "An agent reference is missing or unavailable to this Space",
  ]);
  expect(loaded).toBe(true);
});

it("does not load bot data for workflows without agent references", async () => {
  let loaded = false;
  const availableAgents = async () => {
    loaded = true;
    return { botIds: new Set<string>(), chiefAvailable: false };
  };

  expect(
    await workflowAgentReferenceIssues(
      WorkflowDefinitionSchema.parse({
        schemaVersion: 1,
        nodes: [{ id: "manual", type: "trigger.manual", config: {} }],
        edges: [],
      }),
      availableAgents,
    ),
  ).toEqual([]);
  expect(loaded).toBe(false);
});
