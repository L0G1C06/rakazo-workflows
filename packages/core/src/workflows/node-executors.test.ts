import type { WorkflowNode } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { createWorkflowNodeExecutorRegistry } from "./node-executors.js";

const context = (node: WorkflowNode) => ({
  node,
  runInput: { environment: "prod" },
  variables: { branch: "main" },
  predecessorOutputs: new Map([["previous", { ready: true, name: "release" }]]),
  workflow: { id: "workflow-id", runId: "run-id", version: 1, triggerSource: "manual" },
  signal: new AbortController().signal,
});

it("runs the manual trigger and selects conditional, switch, and parallel output ports", async () => {
  const registry = createWorkflowNodeExecutorRegistry();
  await expect(
    registry["trigger.manual"](context({ id: "manual", type: "trigger.manual", config: {} })),
  ).resolves.toMatchObject({ output: { input: { environment: "prod" } } });
  await expect(
    registry["logic.if_else"](
      context({
        id: "if",
        type: "logic.if_else",
        config: { expression: "{{nodes.previous.output.ready}}" },
      }),
    ),
  ).resolves.toMatchObject({ activePorts: ["true"] });
  await expect(
    registry["logic.switch"](
      context({
        id: "switch",
        type: "logic.switch",
        config: { expression: "{{nodes.previous.output.name}}", caseValues: "release\nmain" },
      }),
    ),
  ).resolves.toMatchObject({ activePorts: ["case-1"] });
  await expect(
    registry["logic.parallel"](
      context({ id: "parallel", type: "logic.parallel", config: { branches: 3 } }),
    ),
  ).resolves.toMatchObject({ activePorts: ["branch-1", "branch-2", "branch-3"] });
});

it("waits without a worker sleep and reports unsupported nodes explicitly", async () => {
  const registry = createWorkflowNodeExecutorRegistry();
  const wait = await registry["logic.wait"](
    context({ id: "wait", type: "logic.wait", config: { durationSeconds: 10 } }),
  );
  expect(wait.waitUntil?.getTime()).toBeGreaterThan(Date.now());
  await expect(
    registry["executor.shell_command"](
      context({
        id: "shell",
        type: "executor.shell_command",
        config: { command: "echo unsafe", workingDirectory: "." },
      }),
    ),
  ).rejects.toThrow("is not supported by the workflow engine yet");
});
