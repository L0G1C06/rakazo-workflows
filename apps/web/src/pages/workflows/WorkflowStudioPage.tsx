import "@xyflow/react/style.css";

import { Trans, useLingui } from "@lingui/react/macro";
import type {
  Workflow,
  WorkflowHumanInteraction,
  WorkflowNode,
  WorkflowNodeExecution,
  WorkflowNodeLibraryType,
} from "@rakazo/contracts";
import { WorkflowNodeSchema } from "@rakazo/contracts";
import { followStream } from "@rakazo/core";
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  SectionHeading,
  Spinner,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ReactFlowProvider } from "@xyflow/react";
import {
  ArrowLeft,
  Check,
  ListTree,
  PanelLeft,
  PanelRight,
  Redo2,
  Save,
  Trash2,
  Undo2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Notice } from "../../components/Notice";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorCode, errorText } from "../../lib/query/user-error";
import {
  NodeLibrary,
  StudioSelectionActions,
  WorkflowCanvas,
  WorkflowExecutions,
  WorkflowInspector,
} from "./WorkflowEditorCanvas";
import type { WorkflowEditorDraftData } from "./workflow-editor-model";
import { removeWorkflowEditorSelection } from "./workflow-editor-model";
import { WORKFLOW_NODE_REGISTRY } from "./workflow-node-registry";

type EditableWorkflow = WorkflowEditorDraftData;
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = Record<string, JsonValue>;

type WorkflowEditorDraft = {
  workflowId: string;
  baseUpdatedAt: string;
  baseline: EditableWorkflow;
  current: EditableWorkflow;
};

type WorkflowEditorHistory = {
  past: EditableWorkflow[];
  future: EditableWorkflow[];
};

const WORKFLOW_HISTORY_LIMIT = 40;

function editableFromWorkflow(workflow: Workflow): EditableWorkflow {
  return {
    name: workflow.name,
    description: workflow.description,
    definition: workflow.definition,
    layout: workflow.layout,
  };
}

function editorDraftFromWorkflow(workflow: Workflow): WorkflowEditorDraft {
  const editable = editableFromWorkflow(workflow);
  return {
    workflowId: workflow.id,
    baseUpdatedAt: workflow.updatedAt,
    baseline: editable,
    current: editable,
  };
}

function isDirty(draft: WorkflowEditorDraft) {
  return JSON.stringify(draft.current) !== JSON.stringify(draft.baseline);
}

function sameIds(left: string[], right: string[]) {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

export function WorkflowStudioPage() {
  const { workflowId = "" } = useParams<{ workflowId: string }>();
  return <WorkflowStudio key={workflowId} workflowId={workflowId} />;
}

function WorkflowStudio({ workflowId }: { workflowId: string }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  useEffect(
    () =>
      followStream(
        (signal) => queries.notifications.subscribe.call(undefined, { signal }),
        (frame) => {
          if (frame.type === "workflows") void spaceChanged("workflows", queryClient);
        },
      ),
    [queries, queryClient],
  );
  const detailOptions = queries.workflows.get.queryOptions({ input: { workflowId } });
  const detail = useQuery({ ...detailOptions, refetchOnMount: "always" });
  const workflow = detail.data?.workflow;
  const [draft, setDraft] = useState<WorkflowEditorDraft | null>(null);
  const draftRef = useRef<WorkflowEditorDraft | null>(null);
  const [history, setHistory] = useState<WorkflowEditorHistory>({ past: [], future: [] });
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdgeIds, setSelectedEdgeIds] = useState<string[]>([]);
  const [validationVersion, setValidationVersion] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [runsOpen, setRunsOpen] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [executeOpen, setExecuteOpen] = useState(false);
  const [runInputText, setRunInputText] = useState("{}");
  const [runInputError, setRunInputError] = useState(false);

  function resetDraft(workflow: Workflow, clearHistory = false) {
    const next = editorDraftFromWorkflow(workflow);
    draftRef.current = next;
    setDraft(next);
    if (clearHistory) setHistory({ past: [], future: [] });
  }

  useEffect(() => {
    if (!workflow) return;
    const current = draftRef.current;
    if (
      !current ||
      current.workflowId !== workflow.id ||
      (!isDirty(current) && current.baseUpdatedAt !== workflow.updatedAt)
    )
      resetDraft(workflow, true);
  }, [workflow]);

  const update = useSave({
    save: (input: WorkflowEditorDraft, rpc) =>
      rpc.workflows.update({
        workflowId: input.workflowId,
        expectedUpdatedAt: input.baseUpdatedAt,
        name: input.current.name.trim(),
        description: input.current.description.trim(),
        definition: input.current.definition,
        layout: input.current.layout,
      }),
    stale: [detailOptions.queryKey, queries.workflows.list.queryKey()],
    failed: t`Could not save workflow.`,
    onSaved: (saved) => {
      resetDraft(saved);
      setValidationVersion(null);
      toast.success(t`Saved`);
    },
    onFailed: (error) => {
      if (errorCode(error) === "CONFLICT") void detail.refetch();
    },
  });

  const remove = useSave({
    save: (id: string, rpc) => rpc.workflows.remove({ workflowId: id }),
    stale: [queries.workflows.list.queryKey()],
    failed: t`Could not delete workflow.`,
    onSaved: () => {
      toast.success(t`Deleted`);
      navigate("/app/workflows", { replace: true });
    },
  });

  const runsOptions = queries.workflows.listRuns.queryOptions({
    input: { workflowId, limit: 25 },
  });
  const runs = useQuery({ ...runsOptions, refetchOnMount: "always" });
  useEffect(() => {
    if (!selectedRunId && runs.data?.[0]) setSelectedRunId(runs.data[0].id);
  }, [runs.data, selectedRunId]);
  const selectedRunOptions = queries.workflows.getRun.queryOptions({
    input: { runId: selectedRunId ?? "" },
  });
  const selectedRun = useQuery({
    ...selectedRunOptions,
    enabled: Boolean(selectedRunId),
    refetchOnMount: "always",
  });

  const startRun = useSave({
    save: (input: JsonObject, rpc) =>
      rpc.workflows.startRun({
        workflowId,
        clientNonce: crypto.randomUUID(),
        input,
      }),
    stale: [runsOptions.queryKey],
    failed: t`Could not start workflow execution.`,
    onSaved: (run) => {
      setSelectedRunId(run.id);
      setRunsOpen(true);
      setExecuteOpen(false);
      setRunInputText("{}");
      toast.success(t`Execution started`);
    },
  });
  const cancelRun = useSave({
    save: (runId: string, rpc) => rpc.workflows.cancelRun({ runId }),
    stale: [runsOptions.queryKey, selectedRunOptions.queryKey],
    failed: t`Could not cancel workflow execution.`,
    onSaved: () => toast.success(t`Cancellation requested`),
  });
  const answerInteraction = useSave({
    save: (
      input: {
        interactionId: string;
        decision?: "approve" | "reject" | "accept" | "changes" | "request_changes";
        comment: string;
        values: WorkflowHumanInteraction["responses"][number]["values"];
      },
      rpc,
    ) => rpc.workflows.answerInteraction(input),
    stale: [runsOptions.queryKey, selectedRunOptions.queryKey],
    failed: t`Could not send your response.`,
    onSaved: () => toast.success(t`Response sent`),
  });

  function executeWorkflow() {
    let input: JsonValue;
    try {
      input = JSON.parse(runInputText);
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw new Error("Workflow input must be a JSON object");
    } catch {
      setRunInputError(true);
      return;
    }
    setRunInputError(false);
    startRun.run(input as JsonObject);
  }

  const publish = useSave({
    save: (input: { workflowId: string; expectedUpdatedAt: string }, rpc) =>
      rpc.workflows.publish(input),
    stale: [detailOptions.queryKey, queries.workflows.list.queryKey()],
    failed: t`Could not publish workflow.`,
    onSaved: ({ workflow: saved }) => {
      resetDraft(saved);
      setValidationVersion(null);
      toast.success(t`Published`);
    },
  });

  const validationOptions = queries.workflows.validate.queryOptions({ input: { workflowId } });
  const validation = useQuery({
    ...validationOptions,
    enabled: false,
    refetchOnMount: false,
  });
  const validationKey = draft ? `${draft.workflowId}:${draft.baseUpdatedAt}` : null;
  const dirty = draft ? isDirty(draft) : false;
  const validationIsCurrent = Boolean(
    draft && !dirty && validationKey && validationVersion === validationKey,
  );
  const selectedNodes = draft
    ? draft.current.definition.nodes.filter((node) => selectedNodeIds.includes(node.id))
    : [];
  const executionStatuses = useMemo(
    () =>
      new Map<string, WorkflowNodeExecution["status"]>(
        (selectedRun.data?.nodes ?? []).map((node) => [node.nodeId, node.status]),
      ),
    [selectedRun.data?.nodes],
  );
  function updateCurrent(
    updateEditable: (current: EditableWorkflow) => EditableWorkflow,
    recordHistory = true,
  ) {
    const current = draftRef.current;
    if (!current) return;
    const nextEditable = updateEditable(current.current);
    if (JSON.stringify(nextEditable) === JSON.stringify(current.current)) return;
    if (recordHistory) {
      setHistory((currentHistory) => ({
        past: [...currentHistory.past, current.current].slice(-WORKFLOW_HISTORY_LIMIT),
        future: [],
      }));
    }
    const next = { ...current, current: nextEditable };
    draftRef.current = next;
    setDraft(next);
    setValidationVersion(null);
  }

  function undo() {
    const current = draftRef.current;
    const previous = history.past.at(-1);
    if (!current || !previous) return;
    const next = { ...current, current: previous };
    draftRef.current = next;
    setDraft(next);
    setHistory((currentHistory) => ({
      past: currentHistory.past.slice(0, -1),
      future: [current.current, ...currentHistory.future].slice(0, WORKFLOW_HISTORY_LIMIT),
    }));
    setSelectedNodeIds([]);
    setSelectedEdgeIds([]);
    setValidationVersion(null);
  }

  function redo() {
    const current = draftRef.current;
    const following = history.future[0];
    if (!current || !following) return;
    const next = { ...current, current: following };
    draftRef.current = next;
    setDraft(next);
    setHistory((currentHistory) => ({
      past: [...currentHistory.past, current.current].slice(-WORKFLOW_HISTORY_LIMIT),
      future: currentHistory.future.slice(1),
    }));
    setSelectedNodeIds([]);
    setSelectedEdgeIds([]);
    setValidationVersion(null);
  }

  function addNode(type: WorkflowNodeLibraryType, position?: { x: number; y: number }) {
    const nodeId = crypto.randomUUID();
    const node = WorkflowNodeSchema.parse({
      id: nodeId,
      type,
      config: WORKFLOW_NODE_REGISTRY[type].defaultConfig,
    });
    updateCurrent((current) => {
      const index = current.definition.nodes.length;
      return {
        ...current,
        definition: {
          ...current.definition,
          nodes: [...current.definition.nodes, node],
        },
        layout: {
          ...current.layout,
          nodes: {
            ...current.layout.nodes,
            [nodeId]: position ?? {
              x: 80 + (index % 4) * 260,
              y: 72 + Math.floor(index / 4) * 150,
            },
          },
        },
      };
    });
    setSelectedEdgeIds([]);
    setSelectedNodeIds([nodeId]);
  }

  function duplicateSelectedNode() {
    if (!draft || selectedNodes.length !== 1) return;
    const selected = selectedNodes[0];
    if (!selected) return;
    const cloneId = crypto.randomUUID();
    updateCurrent((current) => ({
      ...current,
      definition: {
        ...current.definition,
        nodes: [
          ...current.definition.nodes,
          WorkflowNodeSchema.parse({
            ...selected,
            id: cloneId,
            ...(selected.name ? { name: `${selected.name.slice(0, 114)} copy` } : {}),
          }),
        ],
      },
      layout: {
        ...current.layout,
        nodes: {
          ...current.layout.nodes,
          [cloneId]: {
            x: (current.layout.nodes[selected.id]?.x ?? 80) + 36,
            y: (current.layout.nodes[selected.id]?.y ?? 72) + 36,
          },
        },
      },
    }));
    setSelectedNodeIds([cloneId]);
    setSelectedEdgeIds([]);
  }

  function deleteSelection() {
    if (!draft || (selectedNodeIds.length === 0 && selectedEdgeIds.length === 0)) return;
    updateCurrent((current) => ({
      ...current,
      ...removeWorkflowEditorSelection(current, selectedNodeIds, selectedEdgeIds),
    }));
    setSelectedNodeIds([]);
    setSelectedEdgeIds([]);
  }

  async function validateWorkflow() {
    if (!draft || dirty || validation.isFetching) return;
    setValidationVersion(null);
    const result = await validation.refetch();
    if (result.isSuccess) setValidationVersion(`${draft.workflowId}:${draft.baseUpdatedAt}`);
  }

  async function reloadLatest() {
    const result = await detail.refetch();
    if (!result.data) return;
    resetDraft(result.data.workflow, true);
    setValidationVersion(null);
    setSelectedNodeIds([]);
    setSelectedEdgeIds([]);
  }

  const conflict = Boolean(draft && workflow && workflow.updatedAt !== draft.baseUpdatedAt);
  const publishReady = validationIsCurrent && validation.data?.valid === true;

  if (detail.isPending || (workflow && !draft)) {
    return (
      <div
        className="flex h-full items-center gap-2 px-6 text-body text-muted-foreground"
        role="status"
      >
        <Spinner aria-label={t`Loading workflow`} />
        <Trans>Loading workflow</Trans>
      </div>
    );
  }

  if (!workflow) {
    return (
      <main className="space-y-4 p-6">
        <Button variant="ghost" onClick={() => navigate("/app/workflows")}>
          <ArrowLeft data-icon="inline-start" />
          <Trans>Workflows</Trans>
        </Button>
        <Notice tone="error">{errorText(detail.error, t`Could not load workflow.`)}</Notice>
      </main>
    );
  }

  if (!draft) return null;

  return (
    <main className="relative flex h-full min-h-0 flex-col bg-background">
      <header className="flex min-h-16 flex-wrap items-center gap-2 border-b border-border px-4 py-2 lg:px-6">
        <Button
          variant="ghost"
          size="icon"
          aria-label={t`Back to workflows`}
          className="shrink-0"
          onClick={() => navigate("/app/workflows")}
        >
          <ArrowLeft className="rtl:rotate-180" />
        </Button>
        <div className="me-auto min-w-36">
          <SectionHeading variant="label" className="truncate">
            {draft.current.name}
          </SectionHeading>
          <p className="text-body-sm text-muted-foreground">
            {dirty ? (
              <Trans>Unsaved changes</Trans>
            ) : workflow.status === "PUBLISHED" ? (
              <Trans>Published version {workflow.latestVersion}</Trans>
            ) : (
              <Trans>Draft</Trans>
            )}
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          className="md:hidden"
          onClick={() => setLibraryOpen(true)}
        >
          <PanelLeft data-icon="inline-start" />
          <Trans>Nodes</Trans>
        </Button>
        <Button
          variant="secondary"
          size="sm"
          className="xl:hidden"
          onClick={() => setInspectorOpen(true)}
        >
          <PanelRight data-icon="inline-start" />
          <Trans>Inspector</Trans>
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => setRunsOpen((open) => !open)}
          aria-pressed={runsOpen}
        >
          <ListTree data-icon="inline-start" />
          <Trans>Executions</Trans>
        </Button>
        <Button
          size="sm"
          disabled={workflow.status !== "PUBLISHED" || dirty || startRun.pending}
          onClick={() => {
            setRunInputError(false);
            setExecuteOpen(true);
          }}
        >
          {startRun.pending ? <Spinner data-icon="inline-start" /> : null}
          <Trans>Execute</Trans>
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t`Undo`}
          disabled={history.past.length === 0 || update.pending || publish.pending}
          onClick={undo}
        >
          <Undo2 />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t`Redo`}
          disabled={history.future.length === 0 || update.pending || publish.pending}
          onClick={redo}
        >
          <Redo2 />
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={!dirty || update.pending || publish.pending}
          onClick={() => update.run(draft)}
        >
          {update.pending ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <Save data-icon="inline-start" />
          )}
          <Trans>Save</Trans>
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={dirty || validation.isFetching || update.pending || publish.pending}
          onClick={() => void validateWorkflow()}
        >
          {validation.isFetching ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <Check data-icon="inline-start" />
          )}
          <Trans>Validate</Trans>
        </Button>
        <Button
          size="sm"
          disabled={!publishReady || publish.pending || update.pending}
          onClick={() => publish.run({ workflowId, expectedUpdatedAt: draft.baseUpdatedAt })}
        >
          <Trans>Publish</Trans>
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t`Delete workflow`}
          disabled={remove.pending || update.pending || publish.pending}
          onClick={() => setDeleteOpen(true)}
        >
          <Trash2 />
        </Button>
      </header>

      <div className="flex min-h-0 flex-1">
        <aside className="hidden w-56 shrink-0 flex-col border-e border-border bg-sidebar md:flex">
          <NodeLibrary onAdd={addNode} />
        </aside>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {conflict ? (
            <div className="border-b border-border p-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <Notice tone="error">
                  <Trans>This workflow changed elsewhere. Your unsaved edits are still here.</Trans>
                </Notice>
                <Button variant="secondary" size="sm" onClick={() => void reloadLatest()}>
                  <Trans>Discard edits and reload</Trans>
                </Button>
              </div>
            </div>
          ) : null}
          {update.error && errorCode(update.error) !== "CONFLICT" ? (
            <div className="border-b border-border p-3">
              <Notice tone="error">{errorText(update.error, t`Could not save workflow.`)}</Notice>
            </div>
          ) : null}
          {validation.isError ? (
            <div className="border-b border-border p-3">
              <Notice tone="error">
                {errorText(validation.error, t`Could not validate workflow.`)}
              </Notice>
            </div>
          ) : null}
          {validationIsCurrent && validation.data?.issues.length ? (
            <div className="border-b border-border p-3">
              <Notice tone="error">
                <Trans>Fix the validation issues before publishing.</Trans>
              </Notice>
              <ul className="mt-2 list-disc ps-8 text-body-sm text-destructive">
                {validation.data.issues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {validationIsCurrent && validation.data?.valid ? (
            <div className="border-b border-border p-3">
              <Notice tone="success">
                <Trans>Workflow is valid and ready to publish.</Trans>
              </Notice>
            </div>
          ) : null}
          <ReactFlowProvider>
            <WorkflowCanvas
              draft={draft.current}
              selectedNodeIds={selectedNodeIds}
              selectedEdgeIds={selectedEdgeIds}
              executionStatuses={executionStatuses}
              onSelectionChange={(nodes, edges) => {
                const nextNodeIds = nodes.map((node) => node.id);
                const nextEdgeIds = edges.map((edge) => edge.id);
                setSelectedNodeIds((current) =>
                  sameIds(current, nextNodeIds) ? current : nextNodeIds,
                );
                setSelectedEdgeIds((current) =>
                  sameIds(current, nextEdgeIds) ? current : nextEdgeIds,
                );
              }}
              onEditorChange={(next, recordHistory) =>
                updateCurrent((current) => ({ ...current, ...next }), recordHistory)
              }
              onAddNode={addNode}
            />
          </ReactFlowProvider>
          {runsOpen ? (
            <WorkflowExecutions
              runs={runs.data}
              runsPending={runs.isPending}
              runsError={runs.error}
              selectedRunId={selectedRunId}
              selectedRun={selectedRun.data}
              selectedRunPending={selectedRun.isPending}
              selectedRunError={selectedRun.error}
              cancelPending={cancelRun.pending}
              answerPending={answerInteraction.pending}
              onSelectRun={setSelectedRunId}
              onCancelRun={() => selectedRunId && cancelRun.run(selectedRunId)}
              onAnswerInteraction={(input) => answerInteraction.run(input)}
            />
          ) : null}
        </div>
        <aside className="hidden w-72 shrink-0 flex-col border-s border-border bg-sidebar xl:flex">
          <WorkflowInspector
            workflow={draft.current}
            selectedNode={selectedNodes.length === 1 ? selectedNodes[0] : undefined}
            selectedCount={selectedNodes.length}
            onChangeWorkflow={(changes) => updateCurrent((current) => ({ ...current, ...changes }))}
            onChangeNode={(updatedNode: WorkflowNode) =>
              updateCurrent((current) => ({
                ...current,
                definition: {
                  ...current.definition,
                  nodes: current.definition.nodes.map((node) =>
                    node.id === updatedNode.id ? updatedNode : node,
                  ),
                },
              }))
            }
          />
        </aside>
      </div>

      <Dialog open={libraryOpen} onOpenChange={setLibraryOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              <Trans>Node library</Trans>
            </DialogTitle>
          </DialogHeader>
          <NodeLibrary
            onAdd={(type, position) => {
              addNode(type, position);
              setLibraryOpen(false);
            }}
          />
        </DialogContent>
      </Dialog>
      <Dialog open={inspectorOpen} onOpenChange={setInspectorOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <Trans>Inspector</Trans>
            </DialogTitle>
          </DialogHeader>
          <WorkflowInspector
            workflow={draft.current}
            selectedNode={selectedNodes.length === 1 ? selectedNodes[0] : undefined}
            selectedCount={selectedNodes.length}
            onChangeWorkflow={(changes) => updateCurrent((current) => ({ ...current, ...changes }))}
            onChangeNode={(updatedNode: WorkflowNode) =>
              updateCurrent((current) => ({
                ...current,
                definition: {
                  ...current.definition,
                  nodes: current.definition.nodes.map((node) =>
                    node.id === updatedNode.id ? updatedNode : node,
                  ),
                },
              }))
            }
          />
        </DialogContent>
      </Dialog>
      <Dialog open={executeOpen} onOpenChange={setExecuteOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <Trans>Execute workflow</Trans>
            </DialogTitle>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor="workflow-run-input">
              <Trans>Initial inputs (JSON)</Trans>
            </FieldLabel>
            <Textarea
              id="workflow-run-input"
              value={runInputText}
              onChange={(event) => {
                setRunInputText(event.target.value);
                setRunInputError(false);
              }}
              rows={8}
              className="font-mono text-caption"
              aria-invalid={runInputError}
            />
          </Field>
          {runInputError ? (
            <Notice tone="error">
              <Trans>Enter a valid JSON object for the workflow inputs.</Trans>
            </Notice>
          ) : null}
          {startRun.error ? (
            <Notice tone="error">
              {errorText(startRun.error, t`Could not start workflow execution.`)}
            </Notice>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setExecuteOpen(false)}>
              <Trans>Cancel</Trans>
            </Button>
            <Button disabled={startRun.pending} onClick={executeWorkflow}>
              {startRun.pending ? <Spinner data-icon="inline-start" /> : null}
              <Trans>Execute</Trans>
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <div className="flex items-center justify-between border-t border-border px-4 py-2 text-body-sm text-muted-foreground">
        <span>
          <Trans>{draft.current.definition.nodes.length} nodes</Trans>
        </span>
        <span>
          <Trans>Updated {formatRelativeTime(workflow.updatedAt)}</Trans>
        </span>
      </div>
      <ConfirmDialog
        open={deleteOpen}
        onCancel={() => setDeleteOpen(false)}
        title={t`Delete ${workflow.name}?`}
        description={t`Deleting this workflow also permanently deletes its execution history. Cancel active executions before deleting it.`}
        confirmLabel={t`Delete`}
        busy={remove.pending}
        onConfirm={() => remove.run(workflowId)}
      />
      <StudioSelectionActions
        selectedNodes={selectedNodes}
        selectedEdgeIds={selectedEdgeIds}
        onDuplicate={duplicateSelectedNode}
        onDelete={deleteSelection}
      />
    </main>
  );
}
