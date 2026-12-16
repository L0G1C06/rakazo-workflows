import type { BackgroundJob } from "@rakazo/adapter-kit";

export function workflowContinuationJob(runId: string, availableAt = new Date()): BackgroundJob {
  return {
    name: "workflow.continue",
    payload: { runId },
    availableAt,
    replaceKey: `workflow:${runId}`,
    maxAttempts: 25,
  };
}
