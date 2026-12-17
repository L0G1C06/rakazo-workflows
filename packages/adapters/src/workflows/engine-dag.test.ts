import { WorkflowDefinitionSchema } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { availableNodes, nodeRunInput } from "./engine-dag.js";

it("collects every nonempty ancestor output and skips missing or empty ones", () => {
  const definition = WorkflowDefinitionSchema.parse({
    schemaVersion: 1,
    nodes: [
      { id: "manual", type: "trigger.manual", config: {} },
      { id: "request", type: "executor.http_request", config: {} },
      { id: "agent", type: "agent.rakazo_chief", config: {} },
      { id: "unrelated", type: "logic.wait", config: {} },
    ],
    edges: [
      { id: "manual-request", source: "manual", target: "request" },
      { id: "request-agent", source: "request", target: "agent" },
      { id: "manual-agent", source: "manual", target: "agent" },
    ],
  });

  const result = nodeRunInput(
    definition.nodes[2]!,
    definition,
    { activity: "Plan authentication", requirements: ["JWT", "RBAC"] },
    [
      {
        nodeId: "manual",
        status: "COMPLETED",
        output: { input: { activity: "Plan authentication" } },
      },
      { nodeId: "request", status: "COMPLETED", output: { status: 200, body: [{ id: 1 }] } },
      { nodeId: "empty", status: "COMPLETED", output: {} },
      { nodeId: "missing", status: "COMPLETED", output: null },
      { nodeId: "unrelated", status: "COMPLETED", output: { shouldNotAppear: true } },
    ],
  );

  expect(Object.fromEntries(result.predecessorOutputs)).toEqual({
    manual: { input: { activity: "Plan authentication" } },
    request: { status: 200, body: [{ id: 1 }] },
  });
});

it("routes a Chief output only to the connected agent it delegated to", () => {
  const definition = WorkflowDefinitionSchema.parse({
    schemaVersion: 1,
    nodes: [
      { id: "manual", type: "trigger.manual", config: {} },
      { id: "chief", type: "agent.rakazo_chief", config: {} },
      { id: "rodar", type: "agent.rakazo", config: { agentId: "rodar-id" } },
      {
        id: "constance",
        type: "agent.specialized_bot",
        config: { botId: "constance-id" },
      },
    ],
    edges: [
      { id: "manual-chief", source: "manual", target: "chief" },
      { id: "chief-rodar", source: "chief", target: "rodar" },
      { id: "chief-constance", source: "chief", target: "constance" },
    ],
  });
  const now = new Date();
  const result = availableNodes(
    definition,
    [
      { nodeId: "manual", status: "COMPLETED", activePorts: ["out"], output: {}, wakeAt: null },
      {
        nodeId: "chief",
        status: "COMPLETED",
        activePorts: ["out"],
        output: { delegations: [{ agentId: "rodar-id", status: "completed" }] },
        wakeAt: null,
      },
      { nodeId: "rodar", status: "PENDING", activePorts: [], output: null, wakeAt: null },
      {
        nodeId: "constance",
        status: "PENDING",
        activePorts: [],
        output: null,
        wakeAt: null,
      },
    ],
    now,
  );

  expect(result).toEqual({ ready: ["rodar"], skipped: ["constance"] });
});

it("keeps intentional Chief delegation to multiple connected agents", () => {
  const definition = WorkflowDefinitionSchema.parse({
    schemaVersion: 1,
    nodes: [
      { id: "chief", type: "agent.rakazo_chief", config: {} },
      { id: "rodar", type: "agent.rakazo", config: { agentId: "rodar-id" } },
      {
        id: "constance",
        type: "agent.specialized_bot",
        config: { botId: "constance-id" },
      },
    ],
    edges: [
      { id: "chief-rodar", source: "chief", target: "rodar" },
      { id: "chief-constance", source: "chief", target: "constance" },
    ],
  });
  const result = availableNodes(
    definition,
    [
      {
        nodeId: "chief",
        status: "COMPLETED",
        activePorts: ["out"],
        output: {
          delegations: [
            { agentId: "rodar-id", status: "completed" },
            { agentId: "constance-id", status: "completed" },
          ],
        },
        wakeAt: null,
      },
      { nodeId: "rodar", status: "PENDING", activePorts: [], output: null, wakeAt: null },
      {
        nodeId: "constance",
        status: "PENDING",
        activePorts: [],
        output: null,
        wakeAt: null,
      },
    ],
    new Date(),
  );

  expect(result).toEqual({ ready: ["rodar", "constance"], skipped: [] });
});

it("does not fan out to connected agents when Chief delegated to none", () => {
  const definition = WorkflowDefinitionSchema.parse({
    schemaVersion: 1,
    nodes: [
      { id: "chief", type: "agent.rakazo_chief", config: {} },
      { id: "rodar", type: "agent.rakazo", config: { agentId: "rodar-id" } },
      {
        id: "constance",
        type: "agent.specialized_bot",
        config: { botId: "constance-id" },
      },
    ],
    edges: [
      { id: "chief-rodar", source: "chief", target: "rodar" },
      { id: "chief-constance", source: "chief", target: "constance" },
    ],
  });
  const result = availableNodes(
    definition,
    [
      {
        nodeId: "chief",
        status: "COMPLETED",
        activePorts: ["out"],
        output: { responseText: "No agent was needed.", delegations: [] },
        wakeAt: null,
      },
      { nodeId: "rodar", status: "PENDING", activePorts: [], output: null, wakeAt: null },
      {
        nodeId: "constance",
        status: "PENDING",
        activePorts: [],
        output: null,
        wakeAt: null,
      },
    ],
    new Date(),
  );

  expect(result).toEqual({ ready: [], skipped: ["rodar", "constance"] });
});
