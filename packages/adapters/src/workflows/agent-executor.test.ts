import type { AgentExecutionInput } from "@rakazo/contracts";
import { WorkflowNodeSchema } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { createRakazoAgentExecutors } from "./agent-executor.js";

function context(nodeValue: unknown) {
  return {
    node: WorkflowNodeSchema.parse(nodeValue),
    runInput: { request: "Review the patch" },
    variables: {},
    predecessorOutputs: new Map([["previous", { value: "diff content" }]]),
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
  } as const;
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
      inputs: { request: "Review the patch", source: "diff content" },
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
