import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER } from "@rakazo/core";
import { expect, it, vi } from "vitest";
import { workflowAgentRunForResult } from "./workflow-agent-wake.js";

it("follows native helper_result and helper runs back to the workflow's Chief task", async () => {
  const findFirst = vi
    .fn()
    .mockResolvedValueOnce({ delegatedFromRunId: "helper-run" })
    .mockResolvedValueOnce({ delegatedFromRunId: "chief-run" });

  await expect(
    workflowAgentRunForResult({ run: { findFirst } } as never, "space-1", "helper-result-run"),
  ).resolves.toBe("chief-run");
  expect(findFirst).toHaveBeenNthCalledWith(1, {
    where: { id: "helper-result-run", spaceId: "space-1", trigger: HELPER_RESULT_TRIGGER },
    select: { delegatedFromRunId: true },
  });
  expect(findFirst).toHaveBeenNthCalledWith(2, {
    where: { id: "helper-run", spaceId: "space-1", trigger: BACKGROUND_HELPER_TRIGGER },
    select: { delegatedFromRunId: true },
  });
});

it("does not wake a workflow for an unrelated or incomplete helper result", async () => {
  const findFirst = vi.fn().mockResolvedValueOnce(null);
  await expect(
    workflowAgentRunForResult({ run: { findFirst } } as never, "space-1", "ordinary-run"),
  ).resolves.toBeUndefined();
  expect(findFirst).toHaveBeenCalledOnce();
});
