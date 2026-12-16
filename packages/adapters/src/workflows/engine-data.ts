import { WorkflowNodeExecutionSchema, WorkflowRunSchema } from "@rakazo/contracts";
import { readJsonColumn } from "@rakazo/db";

const MAX_NODE_DATA_BYTES = 128 * 1024;

export function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Workflow node failed";
  return message
    .replace(
      /(authorization|cookie|token|secret|password|api[_-]?key)=([^&\s]+)/gi,
      "$1=[redacted]",
    )
    .slice(0, 2_000);
}

export function safeLogs(logs: { level: "info" | "warning" | "error"; message: string }[] = []) {
  return logs.slice(0, 20).map(({ level, message }) => ({
    level,
    message: safeError(new Error(message)),
  }));
}

export function ensureJsonObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be a JSON object`);
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_NODE_DATA_BYTES)
    throw new Error(`${label} exceeded the 128 KB execution limit`);
  return value as Record<string, unknown>;
}

export function executionVariables(runInput: Record<string, unknown>): Record<string, unknown> {
  return Object.hasOwn(runInput, "variables")
    ? ensureJsonObject(runInput.variables, "Execution variables")
    : {};
}

export function runInputFromStorage(value: unknown, runId: string): Record<string, unknown> {
  return readJsonColumn(
    WorkflowRunSchema.shape.input,
    value,
    { table: "workflow_runs", column: "input", id: runId },
    "reject",
  );
}

export function attemptHistory(value: unknown, nodeRunId: string) {
  return readJsonColumn(
    WorkflowNodeExecutionSchema.shape.attemptRecords,
    value,
    { table: "workflow_node_runs", column: "history", id: nodeRunId },
    "reject",
  );
}

export function withAttempt(
  history: ReturnType<typeof attemptHistory>,
  attempt: number,
  change: Record<string, unknown>,
) {
  return WorkflowNodeExecutionSchema.shape.attemptRecords.parse(
    history.map((record) => (record.attempt === attempt ? { ...record, ...change } : record)),
  );
}
