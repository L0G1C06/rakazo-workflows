import { Trans, useLingui } from "@lingui/react/macro";
import type { WorkflowNodeExecution, WorkflowRun, WorkflowRunDetails } from "@rakazo/contracts";
import { Button, Disclosure, SectionHeading, Spinner } from "@rakazo/ui-web";
import { Notice } from "../../components/Notice";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { errorText } from "../../lib/query/user-error";
import { getWorkflowNodeLabel } from "./workflow-node-registry";

export function WorkflowExecutions({
  runs,
  runsPending,
  runsError,
  selectedRunId,
  selectedRun,
  selectedRunPending,
  selectedRunError,
  cancelPending,
  onSelectRun,
  onCancelRun,
}: {
  runs: WorkflowRun[] | undefined;
  runsPending: boolean;
  runsError: Error | null;
  selectedRunId: string | null;
  selectedRun: WorkflowRunDetails | undefined;
  selectedRunPending: boolean;
  selectedRunError: Error | null;
  cancelPending: boolean;
  onSelectRun: (runId: string) => void;
  onCancelRun: () => void;
}) {
  const { t } = useLingui();
  return (
    <section className="max-h-[42vh] shrink-0 overflow-y-auto border-t border-border bg-background p-4">
      <SectionHeading variant="label" className="mb-3">
        <Trans>Recent executions</Trans>
      </SectionHeading>
      {runsPending ? (
        <div
          className="flex items-center gap-2 py-2 text-body-sm text-muted-foreground"
          role="status"
        >
          <Spinner aria-label={t`Loading executions`} />
          <Trans>Loading executions</Trans>
        </div>
      ) : runsError ? (
        <Notice tone="error">{errorText(runsError, t`Could not load executions.`)}</Notice>
      ) : runs?.length ? (
        <ul className="divide-y divide-border">
          {runs.map((run) => (
            <li key={run.id}>
              <Button
                variant="ghost"
                className={`h-auto w-full justify-between gap-3 py-2 text-start ${selectedRunId === run.id ? "bg-muted" : ""}`}
                aria-pressed={selectedRunId === run.id}
                onClick={() => onSelectRun(run.id)}
              >
                <span className="text-body-sm font-medium">{runStatus(run)}</span>
                <span className="text-body-sm text-muted-foreground">
                  <Trans>Version {run.workflowVersion}</Trans>
                </span>
                <time
                  className="text-body-sm text-muted-foreground"
                  dateTime={run.createdAt}
                  title={new Date(run.createdAt).toLocaleString()}
                >
                  {formatRelativeTime(run.createdAt)}
                </time>
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-body-sm text-muted-foreground">
          <Trans>No executions yet</Trans>
        </p>
      )}
      {selectedRunId ? (
        <div className="mt-3 border-t border-border pt-3">
          {selectedRunPending ? (
            <div
              className="flex items-center gap-2 py-2 text-body-sm text-muted-foreground"
              role="status"
            >
              <Spinner aria-label={t`Loading execution details`} />
              <Trans>Loading execution details</Trans>
            </div>
          ) : selectedRunError ? (
            <Notice tone="error">
              {errorText(selectedRunError, t`Could not load execution details.`)}
            </Notice>
          ) : selectedRun ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SectionHeading variant="label">{runStatus(selectedRun)}</SectionHeading>
                {selectedRun.durationMs !== null ? (
                  <span className="text-caption text-muted-foreground">
                    {formatDuration(selectedRun.durationMs)}
                  </span>
                ) : null}
                {selectedRun.status === "QUEUED" || selectedRun.status === "RUNNING" ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={cancelPending}
                    onClick={onCancelRun}
                  >
                    {cancelPending ? <Spinner data-icon="inline-start" /> : null}
                    <Trans>Cancel execution</Trans>
                  </Button>
                ) : null}
              </div>
              {selectedRun.error ? <Notice tone="error">{selectedRun.error}</Notice> : null}
              <section>
                <SectionHeading variant="label" className="mb-2">
                  <Trans>Steps</Trans>
                </SectionHeading>
                <ul className="space-y-2">
                  {selectedRun.nodes.map((node) => (
                    <li key={node.nodeId} className="rounded-lg border border-border p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-body-sm font-medium">
                          {getWorkflowNodeLabel(node.nodeType)}
                        </span>
                        <span className="flex items-center gap-2">
                          {node.durationMs !== null ? (
                            <span className="text-caption text-muted-foreground">
                              {formatDuration(node.durationMs)}
                            </span>
                          ) : null}
                          <span
                            className={`rounded-full px-2 py-0.5 text-caption ${nodeStatusTone(node.status)}`}
                          >
                            {nodeStatusLabel(node.status)}
                          </span>
                        </span>
                      </div>
                      {node.error ? (
                        <Notice className="mt-2" tone="error">
                          {node.error}
                        </Notice>
                      ) : null}
                      {isAgentNode(node.nodeType) && node.output ? (
                        <AgentTaskDetails output={node.output} />
                      ) : null}
                      <JsonOutput value={node.input} label={t`Inputs`} />
                      {node.output ? <JsonOutput value={node.output} label={t`Output`} /> : null}
                      {node.attemptRecords.flatMap((attempt) =>
                        attempt.logs.map((log, index) => (
                          <p
                            key={`${attempt.attempt}-${index}`}
                            className="mt-1 text-caption text-muted-foreground"
                          >
                            <Trans>Attempt {attempt.attempt}:</Trans> {log.message}
                          </p>
                        )),
                      )}
                    </li>
                  ))}
                </ul>
              </section>
              <Disclosure
                summary={<Trans>Execution data</Trans>}
                summaryClassName="text-body-sm font-medium"
              >
                <div className="mt-2 grid gap-3 md:grid-cols-2">
                  <JsonOutput value={selectedRun.input} label={t`Inputs`} />
                  <JsonOutput value={selectedRun.output} label={t`Outputs`} />
                </div>
              </Disclosure>
              <Disclosure
                summary={<Trans>History</Trans>}
                summaryClassName="text-body-sm font-medium"
              >
                <ol className="mt-2 space-y-1">
                  {selectedRun.events.map((event) => (
                    <li
                      key={event.sequence}
                      className="flex items-center justify-between gap-3 text-caption text-muted-foreground"
                    >
                      <span>{runEventLabel(event.type)}</span>
                      <time dateTime={event.createdAt}>{formatRelativeTime(event.createdAt)}</time>
                    </li>
                  ))}
                </ol>
              </Disclosure>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function AgentTaskDetails({ output }: { output: unknown }) {
  const { t } = useLingui();
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const data = output as Record<string, unknown>;
  const reference =
    data.reference && typeof data.reference === "object" && !Array.isArray(data.reference)
      ? (data.reference as Record<string, unknown>)
      : undefined;
  const delegations = Array.isArray(data.delegations) ? data.delegations : [];
  return (
    <section className="mt-2 space-y-1 rounded-md border border-border bg-muted/40 p-2 text-caption">
      {typeof data.agentName === "string" ? (
        <p>
          <Trans>Agent: {data.agentName}</Trans>
        </p>
      ) : null}
      {typeof data.status === "string" ? (
        <p>
          <Trans>Task status: {data.status}</Trans>
        </p>
      ) : null}
      {data.error && typeof data.error === "object" ? (
        <p className="text-destructive">
          {String((data.error as Record<string, unknown>).message ?? "Task failed")}
        </p>
      ) : null}
      {typeof reference?.taskId === "string" ? (
        <p className="break-all text-muted-foreground">
          <Trans>Task ID: {reference.taskId}</Trans>
        </p>
      ) : null}
      {typeof reference?.workflowRunId === "string" ? (
        <p className="break-all text-muted-foreground">
          <Trans>Workflow run ID: {reference.workflowRunId}</Trans>
        </p>
      ) : null}
      {typeof reference?.nodeId === "string" ? (
        <p className="break-all text-muted-foreground">
          <Trans>Workflow node ID: {reference.nodeId}</Trans>
        </p>
      ) : null}
      {typeof data.durationMs === "number" ? (
        <p className="text-muted-foreground">
          <Trans>Agent duration: {formatDuration(data.durationMs)}</Trans>
        </p>
      ) : null}
      {typeof data.responseText === "string" && data.responseText ? (
        <Disclosure summary={t`Agent response`} summaryClassName="font-medium">
          <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-caption">
            {data.responseText}
          </pre>
        </Disclosure>
      ) : null}
      {delegations.length ? (
        <Disclosure
          summary={t`Agent delegations (${delegations.length})`}
          summaryClassName="font-medium"
        >
          <ol className="mt-2 max-h-80 space-y-3 overflow-auto">
            {delegations.map((value, index) => {
              if (!value || typeof value !== "object" || Array.isArray(value)) return null;
              const delegation = value as Record<string, unknown>;
              return (
                <li key={String(delegation.runId ?? index)} className="border-t border-border pt-2">
                  <p className="font-medium">
                    {typeof delegation.agentName === "string"
                      ? delegation.agentName
                      : String(delegation.agentId ?? "Agent")}
                    {typeof delegation.status === "string" ? ` · ${delegation.status}` : ""}
                  </p>
                  {typeof delegation.taskId === "string" ? (
                    <p className="break-all text-muted-foreground">
                      <Trans>Task ID: {delegation.taskId}</Trans>
                    </p>
                  ) : null}
                  {typeof delegation.runId === "string" ? (
                    <p className="break-all text-muted-foreground">
                      <Trans>Run ID: {delegation.runId}</Trans>
                    </p>
                  ) : null}
                  {typeof delegation.task === "string" ? (
                    <p className="mt-1 whitespace-pre-wrap">{delegation.task}</p>
                  ) : null}
                  {typeof delegation.durationMs === "number" ? (
                    <p className="text-muted-foreground">
                      <Trans>Agent duration: {formatDuration(delegation.durationMs)}</Trans>
                    </p>
                  ) : null}
                  {typeof delegation.responseText === "string" && delegation.responseText ? (
                    <Disclosure summary={t`Agent response`} summaryClassName="mt-1 font-medium">
                      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap text-caption">
                        {delegation.responseText}
                      </pre>
                    </Disclosure>
                  ) : null}
                  {delegation.error && typeof delegation.error === "object" ? (
                    <p className="mt-1 text-destructive">
                      {String(
                        (delegation.error as Record<string, unknown>).message ?? "Task failed",
                      )}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ol>
        </Disclosure>
      ) : null}
      {typeof data.consolidatedRunId === "string" ? (
        <p className="break-all text-muted-foreground">
          <Trans>Consolidation run ID: {data.consolidatedRunId}</Trans>
        </p>
      ) : null}
    </section>
  );
}

function isAgentNode(type: string) {
  return (
    type === "agent.rakazo" || type === "agent.rakazo_chief" || type === "agent.specialized_bot"
  );
}

function JsonOutput({ value, label }: { value: unknown; label: string }) {
  return (
    <div className="min-w-0">
      <p className="mb-1 text-caption font-medium text-muted-foreground">{label}</p>
      <pre className="max-h-40 overflow-auto rounded-md bg-muted p-2 text-caption">
        {JSON.stringify(value, null, 2)}
      </pre>
    </div>
  );
}

function formatDuration(durationMs: number) {
  if (durationMs < 1_000) return `${durationMs} ms`;
  if (durationMs < 60_000) return `${(durationMs / 1_000).toFixed(1)} s`;
  return `${Math.floor(durationMs / 60_000)} min ${Math.floor((durationMs % 60_000) / 1_000)} s`;
}

function nodeStatusTone(status: WorkflowNodeExecution["status"]) {
  switch (status) {
    case "COMPLETED":
      return "bg-success/10 text-success";
    case "FAILED":
      return "bg-destructive/10 text-destructive";
    case "RUNNING":
    case "READY":
      return "bg-primary/10 text-primary";
    case "WAITING":
      return "bg-warning/10 text-warning";
    case "CANCELLED":
    case "SKIPPED":
      return "bg-muted text-muted-foreground";
    default:
      return "bg-muted text-muted-foreground";
  }
}

function nodeStatusLabel(status: WorkflowNodeExecution["status"]) {
  switch (status) {
    case "PENDING":
      return <Trans>Pending</Trans>;
    case "READY":
      return <Trans>Ready</Trans>;
    case "RUNNING":
      return <Trans>Running</Trans>;
    case "WAITING":
      return <Trans>Waiting</Trans>;
    case "COMPLETED":
      return <Trans>Completed</Trans>;
    case "FAILED":
      return <Trans>Failed</Trans>;
    case "SKIPPED":
      return <Trans>Skipped</Trans>;
    case "CANCELLED":
      return <Trans>Cancelled</Trans>;
  }
}

function runEventLabel(type: string) {
  switch (type) {
    case "run.queued":
      return <Trans>Execution queued</Trans>;
    case "run.started":
      return <Trans>Execution started</Trans>;
    case "run.completed":
      return <Trans>Execution completed</Trans>;
    case "run.failed":
      return <Trans>Execution failed</Trans>;
    case "run.cancelled":
      return <Trans>Execution cancelled</Trans>;
    case "node.started":
      return <Trans>Step started</Trans>;
    case "node.completed":
      return <Trans>Step completed</Trans>;
    case "node.failed":
      return <Trans>Step failed</Trans>;
    case "node.retry_scheduled":
      return <Trans>Step retry scheduled</Trans>;
    case "node.waiting":
      return <Trans>Step waiting</Trans>;
    case "node.skipped":
      return <Trans>Step skipped</Trans>;
    default:
      return type;
  }
}

function runStatus(run: WorkflowRun) {
  switch (run.status) {
    case "QUEUED":
      return <Trans>Queued</Trans>;
    case "RUNNING":
      return <Trans>Running</Trans>;
    case "WAITING_APPROVAL":
      return <Trans>Waiting for approval</Trans>;
    case "COMPLETED":
      return <Trans>Completed</Trans>;
    case "FAILED":
      return <Trans>Failed</Trans>;
    case "CANCELLED":
      return <Trans>Cancelled</Trans>;
  }
}
