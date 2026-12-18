import type { WorkflowNodeExecution, WorkflowRun } from "@rakazo/contracts";

type WorkflowRunState = WorkflowRun["status"];
type WorkflowNodeState = WorkflowNodeExecution["status"];

const RUN_TRANSITIONS: Readonly<Record<WorkflowRunState, readonly WorkflowRunState[]>> = {
  QUEUED: ["RUNNING", "FAILED", "CANCELLED"],
  RUNNING: ["WAITING_HUMAN", "WAITING_APPROVAL", "COMPLETED", "FAILED", "CANCELLED"],
  WAITING_HUMAN: ["RUNNING", "FAILED", "CANCELLED"],
  WAITING_APPROVAL: ["RUNNING", "FAILED", "CANCELLED"],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

const NODE_TRANSITIONS: Readonly<Record<WorkflowNodeState, readonly WorkflowNodeState[]>> = {
  PENDING: ["READY", "RUNNING", "FAILED", "SKIPPED", "CANCELLED"],
  READY: ["RUNNING", "FAILED", "SKIPPED", "CANCELLED"],
  RUNNING: ["READY", "WAITING", "COMPLETED", "FAILED", "CANCELLED"],
  WAITING: ["RUNNING", "READY", "COMPLETED", "FAILED", "SKIPPED", "CANCELLED"],
  COMPLETED: [],
  FAILED: [],
  SKIPPED: [],
  CANCELLED: [],
};

export function canTransitionWorkflowRun(from: string, to: string): boolean {
  if (!Object.hasOwn(RUN_TRANSITIONS, from) || !Object.hasOwn(RUN_TRANSITIONS, to)) return false;
  return from === to || RUN_TRANSITIONS[from as WorkflowRunState].includes(to as WorkflowRunState);
}

export function canTransitionWorkflowNode(from: string, to: string): boolean {
  if (!Object.hasOwn(NODE_TRANSITIONS, from) || !Object.hasOwn(NODE_TRANSITIONS, to)) return false;
  return (
    from === to || NODE_TRANSITIONS[from as WorkflowNodeState].includes(to as WorkflowNodeState)
  );
}

export function assertWorkflowRunTransition(from: string, to: string): void {
  if (!canTransitionWorkflowRun(from, to))
    throw new Error(`Invalid workflow execution transition: ${from} -> ${to}`);
}

export function assertWorkflowNodeTransition(from: string, to: string): void {
  if (!canTransitionWorkflowNode(from, to))
    throw new Error(`Invalid workflow node transition: ${from} -> ${to}`);
}
