import { describe, expect, it } from "vitest";
import { canTransitionWorkflowNode, canTransitionWorkflowRun } from "./states.js";

describe("workflow execution transitions", () => {
  it("allows queued, active, waiting, retry, and terminal transitions", () => {
    expect(canTransitionWorkflowRun("QUEUED", "RUNNING")).toBe(true);
    expect(canTransitionWorkflowRun("RUNNING", "WAITING_APPROVAL")).toBe(true);
    expect(canTransitionWorkflowRun("RUNNING", "WAITING_HUMAN")).toBe(true);
    expect(canTransitionWorkflowRun("WAITING_HUMAN", "RUNNING")).toBe(true);
    expect(canTransitionWorkflowRun("WAITING_APPROVAL", "RUNNING")).toBe(true);
    expect(canTransitionWorkflowRun("RUNNING", "COMPLETED")).toBe(true);
    expect(canTransitionWorkflowNode("PENDING", "RUNNING")).toBe(true);
    expect(canTransitionWorkflowNode("RUNNING", "READY")).toBe(true);
    expect(canTransitionWorkflowNode("RUNNING", "WAITING")).toBe(true);
    expect(canTransitionWorkflowNode("WAITING", "COMPLETED")).toBe(true);
  });

  it("allows a ready step to fail before its first attempt when execution data is invalid", () => {
    expect(canTransitionWorkflowNode("PENDING", "FAILED")).toBe(true);
    expect(canTransitionWorkflowNode("READY", "FAILED")).toBe(true);
  });

  it("prevents reopening terminal states or resuming a node that never waited", () => {
    expect(canTransitionWorkflowRun("COMPLETED", "RUNNING")).toBe(false);
    expect(canTransitionWorkflowRun("FAILED", "CANCELLED")).toBe(false);
    expect(canTransitionWorkflowNode("COMPLETED", "RUNNING")).toBe(false);
    expect(canTransitionWorkflowNode("PENDING", "COMPLETED")).toBe(false);
  });
});
