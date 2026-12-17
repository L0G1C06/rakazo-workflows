import type { AgentExecutionInput, WorkflowNode } from "@rakazo/contracts";
import { AgentExecutionOutputSchema, WorkflowNodeSchema } from "@rakazo/contracts";
import type { WorkflowNodeExecutorContext } from "@rakazo/core";
import { expect, it, vi } from "vitest";
import { createRakazoAgentExecutors } from "./agent-executor.js";

it("recovers delegated text stored as native message blocks", () => {
  const output = AgentExecutionOutputSchema.parse({
    reference: {
      spaceId: "space-1",
      workflowRunId: "workflow-run-1",
      nodeId: "chief-1",
      agentId: "chief-bot",
      taskId: "task-1",
      runId: "run-1",
    },
    agentName: "Chief",
    status: "COMPLETED",
    durationMs: 12,
    delegations: [
      {
        runId: "helper-run",
        agentId: "specialist-bot",
        agentName: "Specialist",
        status: "completed",
        responseText: [
          { kind: "text", text: "First part." },
          { kind: "image", url: "ignored" },
          { kind: "text", text: "Second part." },
        ],
      },
    ],
  });

  expect(output.delegations[0]?.responseText).toBe("First part.\nSecond part.");
});

function context(nodeValue: unknown): WorkflowNodeExecutorContext {
  return {
    node: WorkflowNodeSchema.parse(nodeValue),
    runInput: { request: "Review the patch" },
    variables: {},
    predecessorOutputs: new Map([["previous", { value: "diff content" }]]),
    predecessorNodes: new Map<string, Pick<WorkflowNode, "id" | "name" | "type">>([
      ["previous", { id: "previous", name: "Fetch Diff", type: "executor.http_request" }],
    ]),
    triggerNode: { id: "manual", name: "Manual Trigger", type: "trigger.manual" },
    workflow: {
      id: "workflow-1",
      runId: "workflow-run-1",
      version: 3,
      triggerSource: "manual",
      spaceId: "space-1",
      userId: "user-1",
    },
    attempt: 2,
    signal: new AbortController().signal,
  };
}

it("maps workflow inputs into a real Rakazo Agent task and persists its reference", async () => {
  const start = vi.fn(async (_input: AgentExecutionInput, _signal?: AbortSignal) => ({
    reference: {
      spaceId: "space-1",
      workflowRunId: "workflow-run-1",
      nodeId: "agent-1",
      agentId: "bot-1",
      taskId: "task-1",
      runId: "run-1",
    },
    agentName: "Reviewer",
    status: "QUEUED" as const,
    durationMs: null,
    delegations: [],
  }));
  const executor = createRakazoAgentExecutors({
    start,
    get: vi.fn(),
    cancel: vi.fn(),
    cancelAttempt: vi.fn(),
  })["agent.rakazo"];
  const result = await executor!(
    context({
      id: "agent-1",
      type: "agent.rakazo",
      config: {
        agentId: "bot-1",
        instructions: "Review {{inputs.request}}",
        context: "Context {{nodes.previous.output.value}}",
        inputMapping: {
          request: "{{inputs.request}}",
          source: "{{nodes.previous.output.value}}",
        },
        responseFormat: "json",
      },
    }),
  );

  expect(start).toHaveBeenCalledWith(
    {
      spaceId: "space-1",
      userId: "user-1",
      workflowRunId: "workflow-run-1",
      nodeId: "agent-1",
      kind: "agent",
      agentId: "bot-1",
      attempt: 2,
      instructions: "Review Review the patch",
      context: "Context diff content",
      inputs: {
        request: "Review the patch",
        source: "diff content",
        workflowContext: {
          trigger: {
            source: "manual",
            nodeId: "manual",
            nodeName: "Manual Trigger",
            nodeType: "trigger.manual",
            input: { request: "Review the patch" },
          },
          sources: [
            {
              nodeId: "previous",
              nodeName: "Fetch Diff",
              nodeType: "executor.http_request",
              output: { value: "diff content" },
            },
          ],
        },
      },
      responseFormat: "json",
    },
    expect.any(AbortSignal),
  );
  expect(result).toMatchObject({
    agentRunId: "run-1",
    agentTaskId: "task-1",
    output: { agentName: "Reviewer", status: "QUEUED" },
  });
  expect(result.waitUntil?.getTime()).toBeGreaterThan(Date.now());
});

it("routes Chief nodes through Space Chief resolution without a client-selected bot id", async () => {
  const start = vi.fn(async (_input: AgentExecutionInput, _signal?: AbortSignal) => ({
    reference: {
      spaceId: "space-1",
      workflowRunId: "workflow-run-1",
      nodeId: "chief-1",
      agentId: "chief-bot",
      taskId: "task-1",
      runId: "run-1",
    },
    agentName: "Chief",
    status: "QUEUED" as const,
    durationMs: null,
    delegations: [],
  }));
  const executor = createRakazoAgentExecutors({
    start,
    get: vi.fn(),
    cancel: vi.fn(),
    cancelAttempt: vi.fn(),
  })["agent.rakazo_chief"];

  await executor!(
    context({
      id: "chief-1",
      type: "agent.rakazo_chief",
      config: {
        instructions: "Coordinate this task",
        context: "",
        inputMapping: {},
        responseFormat: "text",
      },
    }),
  );

  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "chief" }),
    expect.any(AbortSignal),
  );
  expect(start.mock.calls[0]?.[0]).not.toHaveProperty("agentId");
});

it("gives agents unconfigured trigger input and every nonempty ancestor output with provenance", async () => {
  const start = vi.fn(async (_input: AgentExecutionInput, _signal?: AbortSignal) => ({
    reference: {
      spaceId: "space-1",
      workflowRunId: "workflow-run-1",
      nodeId: "agent-1",
      agentId: "bot-1",
      taskId: "task-1",
      runId: "run-1",
    },
    agentName: "Reviewer",
    status: "QUEUED" as const,
    durationMs: null,
    delegations: [],
  }));
  const executor = createRakazoAgentExecutors({
    start,
    get: vi.fn(),
    cancel: vi.fn(),
    cancelAttempt: vi.fn(),
  })["agent.rakazo"];
  const agentContext = context({
    id: "agent-1",
    type: "agent.rakazo",
    config: {
      agentId: "bot-1",
      instructions: "Review the available material",
      context: "",
      responseFormat: "text",
    },
  });
  const withAllSources = {
    ...agentContext,
    predecessorOutputs: new Map([
      ["request", { input: { activity: "Build authentication", requirements: ["JWT", "RBAC"] } }],
      ["analysis", { analysis: { architecture: "Modular Monolith", risks: ["Authorization"] } }],
      ["empty", {}],
      ["null-fields", { result: null, note: " " }],
    ]),
    predecessorNodes: new Map<string, Pick<WorkflowNode, "id" | "name" | "type">>([
      ["request", { id: "request", name: "Request", type: "trigger.manual" }],
      ["analysis", { id: "analysis", name: "Architecture Agent", type: "agent.rakazo" }],
      ["empty", { id: "empty", name: "Empty Branch", type: "logic.merge" }],
      ["null-fields", { id: "null-fields", name: "No Data", type: "executor.http_request" }],
    ]),
  } as const;

  await executor!(withAllSources);

  expect(start.mock.calls[0]?.[0].inputs).toEqual({
    inputs: { request: "Review the patch" },
    predecessorOutputs: {
      request: { input: { activity: "Build authentication", requirements: ["JWT", "RBAC"] } },
      analysis: { analysis: { architecture: "Modular Monolith", risks: ["Authorization"] } },
    },
    workflowContext: {
      trigger: {
        source: "manual",
        nodeId: "manual",
        nodeName: "Manual Trigger",
        nodeType: "trigger.manual",
        input: { request: "Review the patch" },
      },
      sources: [
        {
          nodeId: "request",
          nodeName: "Request",
          nodeType: "trigger.manual",
          output: { input: { activity: "Build authentication", requirements: ["JWT", "RBAC"] } },
        },
        {
          nodeId: "analysis",
          nodeName: "Architecture Agent",
          nodeType: "agent.rakazo",
          output: { analysis: { architecture: "Modular Monolith", risks: ["Authorization"] } },
        },
      ],
    },
  });
});
