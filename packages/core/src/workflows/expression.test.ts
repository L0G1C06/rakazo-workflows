import { expect, it } from "vitest";
import { evaluateWorkflowCondition, resolveWorkflowValue } from "./expression.js";

const context = {
  input: { environment: "staging", retries: 2 },
  variables: { branch: "main" },
  predecessorOutputs: new Map([["build", { status: "passed", count: 3 }]]),
};

it("resolves only execution inputs and outputs produced by predecessor nodes", () => {
  expect(resolveWorkflowValue("{{nodes.build.output.status}}", context)).toBe("passed");
  expect(resolveWorkflowValue("{{variables.branch}}", context)).toBe("main");
  expect(resolveWorkflowValue("Deploy to {{inputs.environment}}", context)).toBe(
    "Deploy to staging",
  );
  expect(() => resolveWorkflowValue("{{nodes.other.output.status}}", context)).toThrow(
    "not available from a predecessor",
  );
  expect(() => resolveWorkflowValue("{{inputs.__proto__.polluted}}", context)).toThrow(
    "Invalid workflow data path",
  );
});

it("evaluates comparisons without evaluating arbitrary code", () => {
  expect(evaluateWorkflowCondition("{{nodes.build.output.count}} >= 3", context)).toBe(true);
  expect(evaluateWorkflowCondition("{{inputs.environment}} == 'staging'", context)).toBe(true);
  expect(evaluateWorkflowCondition("{{inputs.retries}} < 1", context)).toBe(false);
  expect(evaluateWorkflowCondition("true", context)).toBe(true);
  expect(() => evaluateWorkflowCondition("process.exit()", context)).toThrow(
    "Invalid workflow expression",
  );
});
