import { Trans, useLingui } from "@lingui/react/macro";
import type {
  WorkflowNode,
  WorkflowNodeExecution,
  WorkflowNodeLibraryType,
  WorkflowNodeType,
} from "@rakazo/contracts";
import {
  WorkflowNodeLibraryTypeSchema,
  WorkflowNodeSchema,
  workflowNodeDefaultTimeoutSeconds,
  workflowNodePorts,
} from "@rakazo/contracts";
import {
  Button,
  Checkbox,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  SectionHeading,
  Textarea,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import type { Connection, NodeProps, OnEdgesChange, OnNodesChange, Viewport } from "@xyflow/react";
import {
  addEdge,
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  SelectionMode,
  useReactFlow,
} from "@xyflow/react";
import { CircleHelp, Copy, Plus, Trash2 } from "lucide-react";
import type { DragEvent, ReactNode } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Notice } from "../../components/Notice";
import { useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import type {
  WorkflowCanvasEdge,
  WorkflowCanvasNode,
  WorkflowEditorDraftData,
  WorkflowEditorState,
} from "./workflow-editor-model";
import {
  canConnectWorkflowNodes,
  canvasEdges,
  canvasNodes,
  editorStateFromCanvas,
  WORKFLOW_CANVAS_NODE,
  workflowNodeSelectionAfterClick,
} from "./workflow-editor-model";
import type { WorkflowNodeCategory } from "./workflow-node-registry";
import {
  getWorkflowNodeDefinition,
  getWorkflowNodeFieldLabel,
  getWorkflowNodeLabel,
  WORKFLOW_NODE_CATEGORIES,
  WORKFLOW_NODE_REGISTRY,
} from "./workflow-node-registry";

const NODE_LIBRARY_DRAG_TYPE = "application/rakazo-workflow-node";
type EditableWorkflow = WorkflowEditorDraftData;

export function StudioSelectionActions({
  selectedNodes,
  selectedEdgeIds,
  onDuplicate,
  onDelete,
}: {
  selectedNodes: WorkflowEditorState["definition"]["nodes"];
  selectedEdgeIds: string[];
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const { t } = useLingui();
  const singleConnectionSelected = selectedNodes.length === 0 && selectedEdgeIds.length === 1;
  return (
    <div className="pointer-events-none absolute bottom-16 left-1/2 z-10 flex -translate-x-1/2 gap-2">
      {selectedNodes.length === 1 ? (
        <Button
          className="pointer-events-auto shadow-sm"
          variant="secondary"
          size="sm"
          onClick={onDuplicate}
          aria-label={t`Duplicate selected node`}
        >
          <Copy data-icon="inline-start" />
          <Trans>Duplicate</Trans>
        </Button>
      ) : null}
      {selectedNodes.length > 0 || selectedEdgeIds.length > 0 ? (
        <Button
          className="pointer-events-auto shadow-sm"
          variant="destructive-secondary"
          size="sm"
          onClick={onDelete}
          aria-label={singleConnectionSelected ? t`Delete connection` : t`Delete selection`}
        >
          <Trash2 data-icon="inline-start" />
          {singleConnectionSelected ? <Trans>Delete connection</Trans> : <Trans>Delete</Trans>}
        </Button>
      ) : null}
    </div>
  );
}

export function NodeLibrary({
  onAdd,
}: {
  onAdd: (type: WorkflowNodeLibraryType, position?: { x: number; y: number }) => void;
}) {
  const { t } = useLingui();
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<WorkflowNodeCategory | "all">("all");
  const categoryOptions = [
    { value: "Triggers" as const, label: t`Triggers` },
    { value: "AI Agents" as const, label: t`AI Agents` },
    { value: "Executors" as const, label: t`Executors` },
    { value: "Logic" as const, label: t`Logic` },
    { value: "Human Interaction" as const, label: t`Human Interaction` },
  ];
  const entries = Object.values(WORKFLOW_NODE_REGISTRY).filter((entry) => {
    const matchesCategory = category === "all" || entry.category === category;
    const matchesSearch = `${entry.label} ${entry.category}`
      .toLocaleLowerCase()
      .includes(search.trim().toLocaleLowerCase());
    return matchesCategory && matchesSearch;
  });
  const categories = category === "all" ? WORKFLOW_NODE_CATEGORIES : [category];

  function startDrag(type: WorkflowNodeLibraryType, event: DragEvent<HTMLButtonElement>) {
    event.dataTransfer.setData(NODE_LIBRARY_DRAG_TYPE, type);
    event.dataTransfer.effectAllowed = "copy";
  }

  return (
    <section
      className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4"
      aria-label={t`Node library`}
    >
      <SectionHeading variant="label">
        <Trans>Node library</Trans>
      </SectionHeading>
      <Input
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder={t`Search nodes`}
        aria-label={t`Search nodes`}
      />
      <OptionSelect<WorkflowNodeCategory | "all">
        aria-label={t`Filter by category`}
        value={category}
        onValueChange={setCategory}
        options={[{ value: "all", label: t`All categories` }, ...categoryOptions]}
      />
      {entries.length ? (
        categories.map((group) => {
          const groupEntries = entries.filter((entry) => entry.category === group);
          if (!groupEntries.length) return null;
          return (
            <section
              key={group}
              className="flex flex-col gap-2"
              aria-label={categoryOptions.find((option) => option.value === group)?.label}
            >
              <SectionHeading variant="label">{categoryReactLabel(group)}</SectionHeading>
              {groupEntries.map((entry) => {
                const Icon = entry.icon;
                return (
                  <Button
                    key={entry.type}
                    className="h-auto justify-start gap-3 whitespace-normal border border-border bg-background px-3 py-2.5 text-start"
                    variant="ghost"
                    draggable
                    onDragStart={(event) => startDrag(entry.type, event)}
                    onClick={() => onAdd(entry.type)}
                  >
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
                      <Icon size={17} aria-hidden />
                    </span>
                    <span className="min-w-0 text-body-sm font-medium">
                      {getWorkflowNodeLabel(entry.type)}
                    </span>
                  </Button>
                );
              })}
            </section>
          );
        })
      ) : (
        <p className="text-body-sm text-muted-foreground">
          <Trans>No nodes match this search.</Trans>
        </p>
      )}
    </section>
  );
}

export function WorkflowInspector({
  workflow,
  selectedNode,
  selectedCount,
  onChangeWorkflow,
  onChangeNode,
}: {
  workflow: EditableWorkflow;
  selectedNode?: WorkflowNode;
  selectedCount: number;
  onChangeWorkflow: (changes: Partial<Pick<EditableWorkflow, "name" | "description">>) => void;
  onChangeNode: (node: WorkflowNode) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const workflowNameId = useId();
  const workflowDescriptionId = useId();
  const nodeNameId = useId();
  const nodeDescriptionId = useId();
  const botOptions = queries.bots.list.queryOptions();
  const botsQuery = useQuery({
    ...botOptions,
    enabled: Boolean(selectedNode && isBotNode(selectedNode)),
  });
  const nodeFields = selectedNode
    ? (getWorkflowNodeDefinition(selectedNode.type)?.fields ?? [])
    : [];
  const optionLabels: Record<string, string> = {
    pull_request: t`Pull request`,
    issue: t`Issue`,
    release: t`Release`,
    push: t`Push`,
    wait_all: t`Wait for all`,
    first_complete: t`First complete`,
  };

  function updateNode(patch: Partial<WorkflowNode>) {
    if (!selectedNode) return;
    const parsed = WorkflowNodeSchema.safeParse({ ...selectedNode, ...patch });
    if (parsed.success) onChangeNode(parsed.data);
  }

  function updateConfig(key: string, value: unknown) {
    if (!selectedNode) return;
    const parsed = WorkflowNodeSchema.safeParse({
      ...selectedNode,
      config: { ...selectedNode.config, [key]: value },
    });
    if (parsed.success) onChangeNode(parsed.data);
  }

  return (
    <section className="flex min-h-0 flex-col gap-4 overflow-y-auto p-4">
      {selectedNode ? (
        <>
          <SectionHeading variant="label">
            <Trans>Node settings</Trans>
          </SectionHeading>
          <p className="text-body-sm font-medium">{getWorkflowNodeLabel(selectedNode.type)}</p>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={nodeNameId}>
                <Trans>Name</Trans>
              </FieldLabel>
              <Input
                id={nodeNameId}
                value={selectedNode.name ?? ""}
                maxLength={120}
                placeholder={t`Optional`}
                onChange={(event) =>
                  updateNode({ name: event.target.value.trim() ? event.target.value : undefined })
                }
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={nodeDescriptionId}>
                <Trans>Description</Trans>
              </FieldLabel>
              <Textarea
                id={nodeDescriptionId}
                value={selectedNode.description ?? ""}
                maxLength={2000}
                onChange={(event) =>
                  updateNode({ description: event.target.value ? event.target.value : undefined })
                }
              />
            </Field>
            {nodeFields.map((field) => {
              const fieldId = `${nodeNameId}-${field.key}`;
              const value = selectedNode.config[field.key as keyof typeof selectedNode.config];
              return (
                <Field key={field.key}>
                  <FieldLabel htmlFor={fieldId}>
                    {getWorkflowNodeFieldLabel(selectedNode.type, field.key)}
                  </FieldLabel>
                  {field.control === "select" ? (
                    <OptionSelect
                      id={fieldId}
                      value={String(value)}
                      options={(field.options ?? []).map((option) => ({
                        ...option,
                        label: optionLabels[option.value] ?? option.label,
                      }))}
                      onValueChange={(next) => updateConfig(field.key, next)}
                    />
                  ) : field.control === "bot" ? (
                    <OptionSelect
                      id={fieldId}
                      value={typeof value === "string" ? value : null}
                      options={(botsQuery.data ?? [])
                        .filter((bot) => !bot.archivedAt)
                        .map((bot) => ({ value: bot.id, label: bot.name }))}
                      placeholder={botsQuery.isPending ? t`Loading bots` : t`Select a bot`}
                      disabled={botsQuery.isPending || Boolean(botsQuery.error)}
                      onValueChange={(next) => updateConfig(field.key, next)}
                    />
                  ) : field.control === "textarea" ? (
                    <Textarea
                      id={fieldId}
                      value={typeof value === "string" ? value : ""}
                      onChange={(event) => updateConfig(field.key, event.target.value)}
                    />
                  ) : field.control === "number" ? (
                    <Input
                      id={fieldId}
                      type="number"
                      min={field.min}
                      max={field.max}
                      value={typeof value === "number" ? value : ""}
                      onChange={(event) =>
                        updateConfig(field.key, event.currentTarget.valueAsNumber)
                      }
                    />
                  ) : field.control === "checkbox" ? (
                    <Checkbox
                      id={fieldId}
                      checked={value === true}
                      onCheckedChange={(checked) => {
                        if (typeof checked === "boolean") updateConfig(field.key, checked);
                      }}
                    />
                  ) : field.control === "json" ? (
                    <JsonConfigField
                      id={fieldId}
                      value={value}
                      onChange={(next) => updateConfig(field.key, next)}
                    />
                  ) : (
                    <Input
                      id={fieldId}
                      value={typeof value === "string" ? value : ""}
                      onChange={(event) => updateConfig(field.key, event.target.value)}
                    />
                  )}
                  {field.control === "bot" && botsQuery.error ? (
                    <Notice tone="error">
                      {errorText(botsQuery.error, t`Could not load bots.`)}
                    </Notice>
                  ) : null}
                </Field>
              );
            })}
          </FieldGroup>
          {!isWorkflowNodeExecutable(selectedNode.type) ? (
            <Notice tone="warning">
              <Trans>This node is saved with the workflow but does not execute yet.</Trans>
            </Notice>
          ) : null}
          {isWorkflowNodeExecutable(selectedNode.type) ? (
            <>
              <SectionHeading variant="label">
                <Trans>Execution policy</Trans>
              </SectionHeading>
              <FieldGroup>
                <ExecutionNumberField
                  id={`${nodeNameId}-max-attempts`}
                  label={t`Maximum attempts`}
                  value={selectedNode.execution?.maxAttempts ?? 1}
                  min={1}
                  max={5}
                  onChange={(value) =>
                    updateNode(updateExecution(selectedNode, "maxAttempts", value))
                  }
                />
                <ExecutionNumberField
                  id={`${nodeNameId}-retry-delay`}
                  label={t`Retry delay in seconds`}
                  value={selectedNode.execution?.retryDelaySeconds ?? 1}
                  min={0}
                  max={60}
                  onChange={(value) =>
                    updateNode(updateExecution(selectedNode, "retryDelaySeconds", value))
                  }
                />
                {selectedNode.type !== "executor.http_request" ? (
                  <ExecutionNumberField
                    id={`${nodeNameId}-timeout`}
                    label={t`Node timeout in seconds`}
                    value={
                      selectedNode.execution?.timeoutSeconds ??
                      workflowNodeDefaultTimeoutSeconds(selectedNode.type)
                    }
                    min={1}
                    max={300}
                    onChange={(value) =>
                      updateNode(updateExecution(selectedNode, "timeoutSeconds", value))
                    }
                  />
                ) : null}
              </FieldGroup>
            </>
          ) : null}
        </>
      ) : selectedCount > 1 ? (
        <p className="text-body-sm text-muted-foreground">
          <Trans>{selectedCount} nodes selected</Trans>
        </p>
      ) : (
        <>
          <SectionHeading variant="label">
            <Trans>Workflow settings</Trans>
          </SectionHeading>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={workflowNameId}>
                <Trans>Name</Trans>
              </FieldLabel>
              <Input
                id={workflowNameId}
                value={workflow.name}
                maxLength={120}
                onChange={(event) => onChangeWorkflow({ name: event.target.value })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={workflowDescriptionId}>
                <Trans>Description</Trans>
              </FieldLabel>
              <Textarea
                id={workflowDescriptionId}
                value={workflow.description}
                maxLength={2000}
                onChange={(event) => onChangeWorkflow({ description: event.target.value })}
              />
            </Field>
          </FieldGroup>
        </>
      )}
    </section>
  );
}

function JsonConfigField({
  id,
  value,
  onChange,
}: {
  id: string;
  value: unknown;
  onChange: (value: unknown) => void;
}) {
  const { t } = useLingui();
  const serialized = value === undefined ? "" : JSON.stringify(value, null, 2);
  const [text, setText] = useState(serialized);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setText(serialized);
    setInvalid(false);
  }, [serialized]);
  return (
    <>
      <Textarea
        id={id}
        aria-invalid={invalid}
        value={text}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          if (!next.trim()) {
            setInvalid(false);
            onChange(undefined);
            return;
          }
          try {
            onChange(JSON.parse(next));
            setInvalid(false);
          } catch {
            setInvalid(true);
          }
        }}
        className="font-mono text-caption"
        rows={5}
      />
      {invalid ? <Notice tone="error">{t`Enter valid JSON.`}</Notice> : null}
    </>
  );
}

function ExecutionNumberField({
  id,
  label,
  value,
  min,
  max,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(event) => {
          const next = event.currentTarget.valueAsNumber;
          if (Number.isInteger(next) && next >= min && next <= max) onChange(next);
        }}
      />
    </Field>
  );
}

function updateExecution(
  node: WorkflowNode,
  key: "timeoutSeconds" | "maxAttempts" | "retryDelaySeconds",
  value: number,
) {
  const current = {
    timeoutSeconds:
      node.execution?.timeoutSeconds ??
      (node.type === "executor.http_request"
        ? node.config.timeoutSeconds
        : workflowNodeDefaultTimeoutSeconds(node.type)),
    maxAttempts: node.execution?.maxAttempts ?? 1,
    retryDelaySeconds: node.execution?.retryDelaySeconds ?? 1,
  };
  return { execution: { ...current, [key]: value } };
}

function isWorkflowNodeExecutable(type: WorkflowNodeType) {
  return new Set([
    "trigger.manual",
    "agent.rakazo",
    "agent.rakazo_chief",
    "agent.specialized_bot",
    "executor.http_request",
    "logic.if_else",
    "logic.switch",
    "logic.transform",
    "logic.parallel",
    "logic.merge",
    "logic.wait",
    "human.approval",
    "human.user_input",
    "human.review",
  ]).has(type);
}

function isBotNode(node: WorkflowNode) {
  return node.type === "agent.rakazo" || node.type === "agent.specialized_bot";
}

function workflowPortLabel(label: string, t: (message: TemplateStringsArray) => string) {
  switch (label) {
    case "Input":
      return t`Input`;
    case "Output":
      return t`Output`;
    case "True":
      return t`True`;
    case "False":
      return t`False`;
    case "Default":
      return t`Default`;
    case "Approved":
      return t`Approved`;
    case "Rejected":
      return t`Rejected`;
    case "Changes requested":
      return t`Changes requested`;
    default:
      return label;
  }
}

export function WorkflowCanvas({
  draft,
  selectedNodeIds,
  selectedEdgeIds,
  executionStatuses,
  onSelectionChange,
  onEditorChange,
  onAddNode,
}: {
  draft: EditableWorkflow;
  selectedNodeIds: string[];
  selectedEdgeIds: string[];
  executionStatuses?: ReadonlyMap<string, WorkflowNodeExecution["status"]>;
  onSelectionChange: (nodes: WorkflowCanvasNode[], edges: WorkflowCanvasEdge[]) => void;
  onEditorChange: (state: WorkflowEditorState, recordHistory?: boolean) => void;
  onAddNode: (type: WorkflowNodeLibraryType, position?: { x: number; y: number }) => void;
}) {
  const { t } = useLingui();
  const { screenToFlowPosition } = useReactFlow<WorkflowCanvasNode, WorkflowCanvasEdge>();
  const selectedNodes = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds]);
  const selectedEdges = useMemo(() => new Set(selectedEdgeIds), [selectedEdgeIds]);
  const dragHasHistory = useRef(false);
  const nodes = useMemo(
    () => canvasNodes(draft.definition, draft.layout, selectedNodes, executionStatuses),
    [draft.definition, draft.layout, selectedNodes, executionStatuses],
  );
  const edges = useMemo(
    () => canvasEdges(draft.definition, selectedEdges),
    [draft.definition, selectedEdges],
  );
  const nodeTypes = useMemo(() => ({ [WORKFLOW_CANVAS_NODE]: WorkflowCanvasNodeView }), []);

  const onNodesChange: OnNodesChange<WorkflowCanvasNode> = (changes) => {
    if (![...changes].some(({ type }) => type === "position" || type === "remove")) return;
    const nextNodes = changes.applyTo(nodes);
    const hasPosition = [...changes].some(({ type }) => type === "position");
    const recordHistory = !hasPosition || !dragHasHistory.current;
    if (hasPosition) dragHasHistory.current = true;
    onEditorChange(editorStateFromCanvas(nextNodes, edges, draft.layout), recordHistory);
  };

  const onEdgesChange: OnEdgesChange<WorkflowCanvasEdge> = (changes) => {
    if (![...changes].some(({ type }) => type === "remove")) return;
    const nextEdges = changes.applyTo(edges);
    onEditorChange(editorStateFromCanvas(nodes, nextEdges, draft.layout));
  };

  function onConnect(connection: Connection) {
    if (!canConnectWorkflowNodes(draft.definition, connection)) return;
    const nextEdges = addEdge(
      { ...connection, id: crypto.randomUUID(), type: "smoothstep" },
      edges,
    );
    onEditorChange(editorStateFromCanvas(nodes, nextEdges, draft.layout));
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    const draggedType = event.dataTransfer.getData(NODE_LIBRARY_DRAG_TYPE);
    const parsedType = WorkflowNodeLibraryTypeSchema.safeParse(draggedType);
    if (!parsedType.success) return;
    onAddNode(parsedType.data, screenToFlowPosition({ x: event.clientX, y: event.clientY }));
  }

  return (
    <section
      className="relative min-h-0 min-w-0 flex-1 bg-background"
      aria-label={t`Workflow canvas drop area`}
      onDrop={onDrop}
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
    >
      {draft.definition.nodes.length === 0 ? (
        <div className="pointer-events-none absolute inset-0 z-[1] flex items-center justify-center p-6">
          <div className="pointer-events-auto flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-card p-6 text-center shadow-sm">
            <SectionHeading variant="label">
              <Trans>Start with a trigger</Trans>
            </SectionHeading>
            <p className="text-body-sm text-muted-foreground">
              <Trans>Add a node from the library to start building this workflow.</Trans>
            </p>
            <Button onClick={() => onAddNode("trigger.manual")}>
              <Plus data-icon="inline-start" />
              <Trans>Add Manual Trigger</Trans>
            </Button>
          </div>
        </div>
      ) : null}
      <ReactFlow<WorkflowCanvasNode, WorkflowCanvasEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStart={() => {
          dragHasHistory.current = false;
        }}
        onNodeDragStop={() => {
          dragHasHistory.current = false;
        }}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onNodeClick={(event, node) => {
          const selectedIds = workflowNodeSelectionAfterClick(
            selectedNodeIds,
            node.id,
            event.shiftKey,
          );
          onSelectionChange(
            nodes.filter(({ id }) => selectedIds.includes(id)),
            [],
          );
        }}
        onEdgeClick={(_event, edge) => onSelectionChange([], [edge])}
        isValidConnection={(connection) => canConnectWorkflowNodes(draft.definition, connection)}
        onSelectionChange={({ nodes: selectionNodes, edges: selectionEdges }) =>
          onSelectionChange(selectionNodes, selectionEdges)
        }
        onMoveEnd={(event, viewport: Viewport) => {
          if (event) onEditorChange(editorStateFromCanvas(nodes, edges, draft.layout, viewport));
        }}
        defaultViewport={draft.layout.viewport}
        fitView={!draft.layout.viewport && draft.definition.nodes.length > 0}
        selectionMode={SelectionMode.Partial}
        multiSelectionKeyCode="Shift"
        selectionKeyCode="Shift"
        panOnDrag={[0, 1, 2]}
        deleteKeyCode={null}
        aria-label={t`Workflow canvas`}
        className="workflow-canvas"
      >
        <Background gap={20} size={1} />
        <Controls showInteractive={false} />
        <MiniMap pannable zoomable ariaLabel={t`Workflow minimap`} />
      </ReactFlow>
      <div className="pointer-events-none absolute left-3 top-3 z-[2] flex items-center gap-2 rounded-md border border-border bg-background/90 px-2 py-1 text-caption text-muted-foreground">
        <span>
          <Trans>{draft.definition.nodes.length} nodes</Trans>
        </span>
        <span aria-hidden="true" className="size-1 rounded-full bg-muted-foreground" />
        <span>
          <Trans>{draft.definition.edges.length} connections</Trans>
        </span>
      </div>
    </section>
  );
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

function WorkflowCanvasNodeView({ data, selected }: NodeProps<WorkflowCanvasNode>) {
  const { t } = useLingui();
  const workflowNode = data.workflowNode;
  const definition = getWorkflowNodeDefinition(workflowNode.type);
  const Icon = definition?.icon ?? CircleHelp;
  const ports = workflowNodePorts(workflowNode);
  const title = workflowNode.name || getWorkflowNodeLabel(workflowNode.type);
  const executionStatus = data.executionStatus;
  return (
    <div
      className={`relative min-w-52 rounded-xl border bg-card px-3 py-2.5 text-card-foreground shadow-sm ${selected ? "border-primary ring-2 ring-primary/20" : "border-border"}`}
      data-testid="workflow-canvas-node"
    >
      {ports.inputs.map((port, index) => (
        <Handle
          key={port.id}
          type="target"
          position={Position.Left}
          id={port.id}
          title={workflowPortLabel(port.label, t)}
          style={{ top: `${((index + 1) / (ports.inputs.length + 1)) * 100}%` }}
          className="!size-3 !border-2 !border-background !bg-primary"
        />
      ))}
      <div className="flex items-center gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
          <Icon size={18} aria-hidden />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-body-sm font-medium">{title}</span>
          <span className="block text-caption text-muted-foreground">
            {definition ? categoryReactLabel(definition.category) : <Trans>Removed</Trans>}
          </span>
        </span>
      </div>
      {workflowNode.description ? (
        <p className="mt-2 line-clamp-2 text-caption text-muted-foreground">
          {workflowNode.description}
        </p>
      ) : null}
      {executionStatus ? (
        <span
          className={`mt-2 inline-flex rounded-full px-2 py-0.5 text-caption ${nodeStatusTone(executionStatus)}`}
        >
          {nodeStatusLabel(executionStatus)}
        </span>
      ) : null}
      {ports.outputs.map((port, index) => (
        <Handle
          key={port.id}
          type="source"
          position={Position.Right}
          id={port.id}
          title={workflowPortLabel(port.label, t)}
          style={{ top: `${((index + 1) / (ports.outputs.length + 1)) * 100}%` }}
          className="!size-3 !border-2 !border-background !bg-primary"
        />
      ))}
    </div>
  );
}

export { WorkflowExecutions } from "./WorkflowExecutionPanel";

function categoryReactLabel(category: WorkflowNodeCategory): ReactNode {
  switch (category) {
    case "Triggers":
      return <Trans>Triggers</Trans>;
    case "AI Agents":
      return <Trans>AI Agents</Trans>;
    case "Executors":
      return <Trans>Executors</Trans>;
    case "Logic":
      return <Trans>Logic</Trans>;
    case "Human Interaction":
      return <Trans>Human Interaction</Trans>;
  }
}
