// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { Workflow, WorkflowDefinition, WorkflowRunDetails } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const rpcMock = vi.hoisted(() => ({
  notifications: {
    subscribe: vi.fn(),
  },
  bots: {
    list: vi.fn(),
  },
  workflows: {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    validate: vi.fn(),
    publish: vi.fn(),
    listRuns: vi.fn(),
    startRun: vi.fn(),
    getRun: vi.fn(),
    getNodeRun: vi.fn(),
    cancelRun: vi.fn(),
    answerInteraction: vi.fn(),
  },
}));

vi.mock("../../lib/query/rpc", () => ({
  rpc: rpcMock,
  rpcForSpace: () => rpcMock,
  createSpaceRpc: () => rpcMock,
  selectedSpaceId: () => "space-workflows",
}));

import { WorkflowStudioPage } from "./WorkflowStudioPage";
import { WorkflowsPage } from "./WorkflowsPage";

let queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let workflows: Workflow[] = [];
let workflowChange: ReturnType<typeof deferred<{ type: "workflows" }>> | null = null;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeAll(() => {
  i18n.load("en", {});
  i18n.activate("en");
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  queryClient.clear();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  workflowChange = null;
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  workflows = [];
  workflowChange = null;
  rpcMock.notifications.subscribe
    .mockReset()
    .mockImplementation((_input: unknown, { signal }: { signal: AbortSignal }) =>
      (async function* () {
        if (workflowChange) yield await workflowChange.promise;
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      })(),
    );
  rpcMock.bots.list
    .mockReset()
    .mockResolvedValue([{ id: "agent-one", name: "Atlas", archivedAt: null }]);
  rpcMock.workflows.list.mockReset().mockImplementation(async () => [...workflows]);
  rpcMock.workflows.get
    .mockReset()
    .mockImplementation(async ({ workflowId }: { workflowId: string }) => {
      const workflow = workflows.find((item) => item.id === workflowId);
      if (!workflow) throw new Error("Workflow not found.");
      return { workflow, versions: [] };
    });
  rpcMock.workflows.create.mockReset().mockImplementation(async ({ name }: { name: string }) => {
    const created = makeWorkflow({ id: "workflow-one", name });
    workflows = [created, ...workflows];
    return created;
  });
  rpcMock.workflows.update
    .mockReset()
    .mockImplementation(
      async ({
        workflowId,
        name,
        description,
        definition,
        layout,
      }: {
        workflowId: string;
        name: string;
        description: string;
        definition: Workflow["definition"];
        layout: Workflow["layout"];
      }) => {
        const updated = {
          ...workflows.find((item) => item.id === workflowId)!,
          name,
          description,
          definition,
          layout,
          updatedAt: "2026-12-16T12:00:00.000Z",
        };
        workflows = workflows.map((item) => (item.id === workflowId ? updated : item));
        return updated;
      },
    );
  rpcMock.workflows.remove
    .mockReset()
    .mockImplementation(async ({ workflowId }: { workflowId: string }) => {
      workflows = workflows.filter((item) => item.id !== workflowId);
      return { ok: true as const };
    });
  rpcMock.workflows.validate.mockReset().mockResolvedValue({ valid: true, issues: [] });
  rpcMock.workflows.publish
    .mockReset()
    .mockImplementation(async ({ workflowId }: { workflowId: string }) => {
      const workflow = workflows.find((item) => item.id === workflowId)!;
      const published = {
        ...workflow,
        status: "PUBLISHED" as const,
        latestVersion: 1,
        updatedAt: "2026-12-16T13:00:00.000Z",
      };
      workflows = workflows.map((item) => (item.id === workflowId ? published : item));
      return {
        workflow: published,
        version: {
          workflowId,
          version: 1,
          definition: published.definition,
          layout: published.layout,
          publishedByUserId: "user-one",
          createdAt: published.updatedAt,
        },
      };
    });
  rpcMock.workflows.listRuns.mockReset().mockResolvedValue([]);
  rpcMock.workflows.startRun.mockReset();
  rpcMock.workflows.getRun.mockReset();
  rpcMock.workflows.getNodeRun.mockReset();
  rpcMock.workflows.cancelRun.mockReset().mockResolvedValue({ ok: true });
  rpcMock.workflows.answerInteraction.mockReset().mockResolvedValue({ ok: true, completed: true });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

function makeWorkflow(overrides: Partial<Workflow> = {}): Workflow {
  return {
    id: "workflow-one",
    name: "Build pipeline",
    description: "",
    status: "DRAFT",
    latestVersion: 0,
    definition: { schemaVersion: 1, nodes: [], edges: [] },
    layout: { nodes: {} },
    createdAt: "2026-12-16T10:00:00.000Z",
    updatedAt: "2026-12-16T10:00:00.000Z",
    ...overrides,
  };
}

async function mount(path = "/app/workflows") {
  await act(async () =>
    root.render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/app/workflows" element={<WorkflowsPage />} />
              <Route path="/app/workflows/:workflowId" element={<WorkflowStudioPage />} />
              <Route path="/app/:botId" element={<div data-testid="bot-route" />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </I18nProvider>,
    ),
  );
  await act(flush);
}

function button(label: string) {
  return [...document.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label || node.getAttribute("aria-label") === label,
  );
}

async function click(label: string) {
  await act(async () => button(label)?.click());
  await act(flush);
}

async function clickConfirmation(label: string) {
  const dialog = document.querySelector('[role="alertdialog"]');
  const action =
    dialog &&
    [...dialog.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
  await act(async () => action?.click());
  await act(flush);
}

async function fill(label: string, value: string) {
  const fieldLabel = [...document.querySelectorAll("label")].find(
    (node) => node.textContent?.trim() === label,
  );
  const field = fieldLabel && document.getElementById(fieldLabel.htmlFor);
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement))
    throw new Error(`Missing ${label} input`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set;
    setter?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function chooseOption(label: string, option: string) {
  const fieldLabel = [...document.querySelectorAll("label")].find(
    (node) => node.textContent?.trim() === label,
  );
  const trigger = fieldLabel?.htmlFor ? document.getElementById(fieldLabel.htmlFor) : button(label);
  await act(async () => trigger?.click());
  await act(flush);
  const choice = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (node) => node.textContent?.trim() === option,
  );
  if (!choice) throw new Error(`Missing ${option} option`);
  await act(async () => choice.click());
  await act(flush);
}

async function settle() {
  for (let attempt = 0; attempt < 5; attempt += 1) await act(flush);
}

it("creates, reads, updates, and deletes a workflow through the RPC procedures", async () => {
  await mount();
  expect(container.textContent).toContain("No workflows yet");
  expect(container.querySelector('[data-testid="bot-route"]')).toBeNull();

  await click("Create workflow");
  await fill("Name", "  CI pipeline  ");
  await click("Create");

  await settle();
  expect(container.textContent).toContain("Start with a trigger");
  expect(rpcMock.workflows.create).toHaveBeenCalledExactlyOnceWith({ name: "CI pipeline" });
  expect(rpcMock.workflows.get.mock.calls[0]?.[0]).toEqual({ workflowId: "workflow-one" });

  await click("Add Manual Trigger");
  expect(container.querySelector('[data-testid="workflow-canvas-node"]')).not.toBeNull();
  await act(async () =>
    container.querySelector<HTMLElement>('[data-testid="workflow-canvas-node"]')?.click(),
  );
  await settle();
  await fill("Name", "Start build");
  await fill("Description", "Begin the release pipeline");
  await click("Save");

  await settle();
  expect(rpcMock.workflows.update.mock.calls[0]?.[0]).toMatchObject({
    workflowId: "workflow-one",
    expectedUpdatedAt: "2026-12-16T10:00:00.000Z",
    name: "CI pipeline",
    description: "",
    definition: {
      schemaVersion: 1,
      nodes: [
        {
          id: expect.any(String),
          type: "trigger.manual",
          name: "Start build",
          description: "Begin the release pipeline",
          config: {},
        },
      ],
      edges: [],
    },
  });

  await click("Validate");
  expect(rpcMock.workflows.validate).toHaveBeenCalledWith(
    { workflowId: "workflow-one" },
    expect.anything(),
  );
  await settle();
  expect(button("Publish")?.hasAttribute("disabled")).toBe(false);
  await click("Publish");
  expect(rpcMock.workflows.publish.mock.calls[0]?.[0]).toEqual({
    workflowId: "workflow-one",
    expectedUpdatedAt: "2026-12-16T12:00:00.000Z",
  });
  await click("Executions");
  expect(container.textContent).toContain("No executions yet");
  expect(rpcMock.workflows.listRuns).toHaveBeenCalledWith(
    { workflowId: "workflow-one", limit: 25 },
    expect.anything(),
  );

  await click("Delete workflow");
  await clickConfirmation("Delete");
  expect(container.textContent).toContain("No workflows yet");
  expect(rpcMock.workflows.remove.mock.calls[0]?.[0]).toEqual({ workflowId: "workflow-one" });
});

it("marks workflows that have a run waiting for human response", async () => {
  workflows = [makeWorkflow({ waitingRunCount: 2 })];
  await mount();

  expect(container.textContent).toContain("2 waiting for response");
});

it("starts a published workflow, shows persisted node state and outputs, and requests cancellation", async () => {
  const workflow = makeWorkflow({
    status: "PUBLISHED",
    latestVersion: 1,
    definition: {
      schemaVersion: 1,
      nodes: [{ id: "saved-trigger", type: "trigger.manual", config: {} }],
      edges: [],
    },
  });
  workflows = [workflow];
  const run = {
    id: "run-one",
    workflowId: workflow.id,
    workflowVersion: 1,
    status: "RUNNING" as const,
    triggerSource: "manual" as const,
    input: { branch: "main" },
    output: {},
    error: null,
    durationMs: null,
    nodes: [
      { nodeId: "saved-trigger", nodeType: "trigger.manual" as const, status: "RUNNING" as const },
    ],
    createdAt: "2026-12-16T14:00:00.000Z",
    startedAt: "2026-12-16T14:00:00.100Z",
    completedAt: null,
  };
  rpcMock.workflows.listRuns.mockResolvedValue([run]);
  rpcMock.workflows.startRun.mockResolvedValue(run);
  rpcMock.workflows.getRun.mockResolvedValue({
    ...run,
    nodes: [
      {
        nodeId: "saved-trigger",
        nodeType: "trigger.manual",
        status: "RUNNING",
        input: { branch: "main" },
        output: null,
        error: null,
        attempts: 1,
        startedAt: run.startedAt,
        completedAt: null,
        durationMs: null,
        attemptRecords: [],
      },
    ],
    events: [
      {
        sequence: 1,
        type: "run.started",
        nodeId: null,
        data: {},
        createdAt: run.startedAt,
      },
    ],
    interactions: [],
  });

  await mount("/app/workflows/workflow-one");
  expect(button("Execute")).toBeDefined();
  expect(button("Execute")?.hasAttribute("disabled")).toBe(false);
  await click("Execute");
  const runInput = document.getElementById("workflow-run-input");
  expect(runInput).not.toBeNull();
  if (!(runInput instanceof HTMLTextAreaElement)) throw new Error("Missing workflow input editor");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(runInput, '{"branch":"main"}');
    runInput.dispatchEvent(new Event("input", { bubbles: true }));
    runInput.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const dialogExecute = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ].find((node) => node.textContent?.trim() === "Execute");
  await act(async () => dialogExecute?.click());
  await settle();

  expect(rpcMock.workflows.startRun).toHaveBeenCalledWith({
    workflowId: "workflow-one",
    clientNonce: expect.any(String),
    input: { branch: "main" },
  });
  await settle();
  expect(container.textContent).toContain("Execution started");
  expect(container.querySelector('[data-testid="workflow-canvas-node"]')?.textContent).toContain(
    "Running",
  );
  expect(button("Cancel execution")).toBeDefined();
  await click("Cancel execution");
  expect(rpcMock.workflows.cancelRun).toHaveBeenCalledWith({ runId: "run-one" });
});

it("updates execution outputs from workflow signals without reloading the page", async () => {
  workflowChange = deferred<{ type: "workflows" }>();
  const workflow = makeWorkflow({ status: "PUBLISHED", latestVersion: 1 });
  workflows = [workflow];
  const run = {
    id: "run-live",
    workflowId: workflow.id,
    workflowVersion: 1,
    status: "RUNNING" as const,
    triggerSource: "manual" as const,
    input: {},
    output: {},
    error: null,
    durationMs: null,
    nodes: [{ nodeId: "trigger", nodeType: "trigger.manual" as const, status: "RUNNING" as const }],
    createdAt: "2026-12-16T14:00:00.000Z",
    startedAt: "2026-12-16T14:00:00.100Z",
    completedAt: null,
  };
  const nodeRun = {
    nodeId: "trigger",
    nodeType: "trigger.manual" as const,
    status: "RUNNING" as const,
    input: {},
    output: null,
    error: null,
    attempts: 1,
    startedAt: run.startedAt,
    completedAt: null,
    durationMs: null,
    attemptRecords: [],
  };
  let runDetails: WorkflowRunDetails = {
    ...run,
    nodes: [nodeRun],
    events: [
      {
        sequence: 1,
        type: "run.started",
        nodeId: null,
        data: {},
        createdAt: run.startedAt,
      },
    ],
    interactions: [],
  };
  rpcMock.workflows.listRuns.mockResolvedValue([run]);
  rpcMock.workflows.getRun.mockImplementation(async () => runDetails);

  await mount("/app/workflows/workflow-one");
  await click("Executions");
  await vi.waitFor(() => expect(rpcMock.workflows.getRun).toHaveBeenCalled());
  expect(container.textContent).not.toContain("response-ready");

  runDetails = {
    ...runDetails,
    status: "COMPLETED" as const,
    output: { message: "response-ready" },
    nodes: [
      {
        ...nodeRun,
        status: "COMPLETED" as const,
        output: { message: "response-ready" },
        completedAt: "2026-12-16T14:00:01.000Z",
      },
    ],
  };
  await act(async () => workflowChange?.resolve({ type: "workflows" }));
  await settle();

  expect(rpcMock.workflows.getRun).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("response-ready");
});

it("renders approval, review, and dynamic input actions for a waiting execution", async () => {
  const workflow = makeWorkflow({ status: "PUBLISHED", latestVersion: 1 });
  workflows = [workflow];
  const run = {
    id: "run-human",
    workflowId: workflow.id,
    workflowVersion: 1,
    status: "WAITING_HUMAN" as const,
    triggerSource: "manual" as const,
    input: {},
    output: {},
    error: null,
    durationMs: null,
    nodes: [
      { nodeId: "approval", nodeType: "human.approval" as const, status: "WAITING" as const },
      { nodeId: "review", nodeType: "human.review" as const, status: "WAITING" as const },
      { nodeId: "input", nodeType: "human.user_input" as const, status: "WAITING" as const },
    ],
    createdAt: "2026-12-16T14:00:00.000Z",
    startedAt: "2026-12-16T14:00:00.100Z",
    completedAt: null,
  };
  const timestamp = "2026-12-16T14:00:00.100Z";
  const waitingNode = (
    nodeId: string,
    nodeType: "human.approval" | "human.review" | "human.user_input",
  ) => ({
    nodeId,
    nodeType,
    status: "WAITING" as const,
    input: {},
    output: null,
    error: null,
    attempts: 1,
    startedAt: timestamp,
    completedAt: null,
    durationMs: null,
    attemptRecords: [],
  });
  rpcMock.workflows.listRuns.mockResolvedValue([run]);
  rpcMock.workflows.getRun.mockResolvedValue({
    ...run,
    nodes: [
      waitingNode("approval", "human.approval"),
      waitingNode("review", "human.review"),
      waitingNode("input", "human.user_input"),
    ],
    events: [],
    interactions: [
      {
        id: "approval-request",
        workflowRunId: run.id,
        nodeId: "approval",
        iteration: 1,
        type: "approval",
        status: "AWAITING_RESPONSE",
        title: "Approve deployment",
        description: "",
        instructions: "Check the release notes.",
        criteria: "No open incidents",
        context: {},
        fields: [],
        requiredApprovals: 1,
        approverPolicy: "space_members",
        responses: [],
        expiresAt: null,
        createdAt: timestamp,
        completedAt: null,
      },
      {
        id: "review-request",
        workflowRunId: run.id,
        nodeId: "review",
        iteration: 1,
        type: "review",
        status: "AWAITING_RESPONSE",
        title: "Review the result",
        description: "",
        instructions: "Check the generated plan.",
        criteria: "",
        context: { result: "plan output" },
        fields: [],
        requiredApprovals: 1,
        approverPolicy: "space_members",
        responses: [],
        expiresAt: null,
        createdAt: timestamp,
        completedAt: null,
      },
      {
        id: "input-request",
        workflowRunId: run.id,
        nodeId: "input",
        iteration: 1,
        type: "user_input",
        status: "AWAITING_RESPONSE",
        title: "Choose a service",
        description: "Which cache should be used?",
        instructions: "Select the supported cache.",
        criteria: "",
        context: {},
        fields: [
          {
            id: "service",
            label: "Service",
            type: "short_text",
            description: "",
            required: true,
            options: [],
          },
        ],
        requiredApprovals: 1,
        approverPolicy: "space_members",
        responses: [],
        expiresAt: null,
        createdAt: timestamp,
        completedAt: null,
      },
    ],
  } satisfies WorkflowRunDetails);

  await mount("/app/workflows/workflow-one");
  await click("Executions");
  expect(container.textContent).toContain("Approve deployment");
  expect(container.textContent).toContain("Review the result");
  expect(container.textContent).toContain("Choose a service");

  await click("Approve");
  await click("Accept");
  await fill("Service *", "redis");
  await click("Send response");

  expect(rpcMock.workflows.answerInteraction.mock.calls.map(([input]) => input)).toEqual([
    { interactionId: "approval-request", decision: "approve", comment: "", values: {} },
    { interactionId: "review-request", decision: "accept", comment: "", values: {} },
    { interactionId: "input-request", comment: "", values: { service: "redis" } },
  ]);
});

it("undoes and redoes canvas edits", async () => {
  workflows = [makeWorkflow()];
  await mount("/app/workflows/workflow-one");

  await click("Add Manual Trigger");
  expect(container.querySelector('[data-testid="workflow-canvas-node"]')).not.toBeNull();
  await click("Undo");
  expect(container.textContent).toContain("Start with a trigger");
  await click("Redo");
  expect(container.querySelector('[data-testid="workflow-canvas-node"]')).not.toBeNull();
});

it("selects, edits, saves, and deletes a persisted trigger after reopening", async () => {
  workflows = [
    makeWorkflow({
      definition: {
        schemaVersion: 1,
        nodes: [{ id: "saved-trigger", type: "trigger.manual", config: {} }],
        edges: [],
      },
      layout: { nodes: { "saved-trigger": { x: 100, y: 100 } } },
    }),
  ];
  await mount("/app/workflows/workflow-one");

  const trigger = container.querySelector<HTMLElement>('[data-testid="workflow-canvas-node"]');
  expect(trigger).not.toBeNull();
  await act(async () => trigger?.click());
  await settle();
  expect(container.textContent).toContain("Node settings");
  expect(button("Delete selection")).toBeDefined();

  await fill("Name", "Start release");
  await click("Save");
  await settle();
  expect(rpcMock.workflows.update.mock.calls[0]?.[0].definition.nodes[0]).toMatchObject({
    id: "saved-trigger",
    type: "trigger.manual",
    name: "Start release",
  });

  await click("Delete selection");
  expect(container.textContent).toContain("Start with a trigger");
  await click("Save");
  await settle();
  expect(rpcMock.workflows.update.mock.calls[1]?.[0].definition.nodes).toEqual([]);
});

it("extends the selection across saved nodes with Shift-click", async () => {
  workflows = [
    makeWorkflow({
      definition: {
        schemaVersion: 1,
        nodes: [
          { id: "trigger-one", type: "trigger.manual", config: {} },
          { id: "trigger-two", type: "trigger.manual", config: {} },
        ],
        edges: [],
      },
      layout: {
        nodes: {
          "trigger-one": { x: 80, y: 72 },
          "trigger-two": { x: 360, y: 72 },
        },
      },
    }),
  ];
  await mount("/app/workflows/workflow-one");

  const nodes = container.querySelectorAll<HTMLElement>('[data-testid="workflow-canvas-node"]');
  expect(nodes).toHaveLength(2);
  await act(async () => nodes[0]?.click());
  await act(async () =>
    nodes[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })),
  );
  await settle();

  expect(container.textContent).toContain("2 nodes selected");
  expect(button("Delete selection")).toBeDefined();
  await click("Delete selection");
  expect(container.textContent).toContain("Start with a trigger");
  await click("Save");
  await settle();
  expect(rpcMock.workflows.update.mock.calls[0]?.[0].definition.nodes).toEqual([]);
});

it("saves and reloads every registered node type with its typed configuration", async () => {
  workflows = [makeWorkflow()];
  const route = "/app/workflows/workflow-one";
  await mount(route);

  const labels = [
    "Manual Trigger",
    "Webhook Trigger",
    "Schedule Trigger",
    "Git Event Trigger",
    "Rakazo Agent",
    "Rakazo Chief",
    "Specialized Bot",
    "HTTP Request",
    "If / Else",
    "Switch",
    "Transform",
    "Parallel",
    "Merge",
    "Wait",
    "Approval",
    "User Input",
    "Review",
  ];
  for (const label of labels) await click(label);
  expect(container.querySelectorAll('[data-testid="workflow-canvas-node"]')).toHaveLength(
    labels.length,
  );

  await click("Save");
  await settle();
  const saved = rpcMock.workflows.update.mock.calls[0]?.[0] as
    | { definition: WorkflowDefinition; layout: Workflow["layout"] }
    | undefined;
  expect(saved?.definition.nodes.map((node) => node.type)).toEqual([
    "trigger.manual",
    "trigger.webhook",
    "trigger.schedule",
    "trigger.git_event",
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
  ]);
  expect(
    saved?.definition.nodes.find((node) => node.type === "executor.http_request")?.config,
  ).toMatchObject({
    method: "GET",
    url: "",
    timeoutSeconds: 30,
  });
  expect(Object.keys(saved?.layout.nodes ?? {})).toHaveLength(labels.length);

  await act(async () => root.unmount());
  queryClient.clear();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(container);
  await mount(route);
  expect(container.querySelectorAll('[data-testid="workflow-canvas-node"]')).toHaveLength(
    labels.length,
  );
  expect(container.textContent).toContain("Review");
});

it("filters nodes by category and edits type-specific and Space-visible bot settings", async () => {
  workflows = [makeWorkflow()];
  await mount("/app/workflows/workflow-one");

  const library = document.querySelector<HTMLElement>('[aria-label="Node library"]');
  expect(library).not.toBeNull();
  const search = library?.querySelector<HTMLInputElement>('input[aria-label="Search nodes"]');
  expect(search).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(search, "Switch");
    search?.dispatchEvent(new Event("input", { bubbles: true }));
    search?.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(library?.textContent).toContain("Switch");
  expect(library?.textContent).not.toContain("Manual Trigger");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(search, "");
    search?.dispatchEvent(new Event("input", { bubbles: true }));
    search?.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(flush);
  await click("Filter by category");
  const logic = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (option) => option.textContent?.trim() === "Logic",
  );
  expect(logic).toBeDefined();
  await act(async () => logic?.click());
  await act(flush);
  expect(library?.textContent).toContain("If / Else");
  expect(library?.textContent).not.toContain("Manual Trigger");

  await click("Filter by category");
  const allCategories = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (option) => option.textContent?.trim() === "All categories",
  );
  await act(async () => allCategories?.click());
  await act(flush);

  await click("Webhook Trigger");
  await fill("Path", "/hooks/release");
  await click("Rakazo Agent");
  await chooseOption("Agent", "Atlas");
  expect(container.textContent).not.toContain("Input mapping (JSON)");
  await click("Rakazo Chief");
  expect(container.textContent).not.toContain("Input mapping (JSON)");
  await click("Save");
  await settle();

  const saved = rpcMock.workflows.update.mock.calls[0]?.[0];
  expect(saved.definition.nodes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "trigger.webhook",
        config: { method: "POST", path: "/hooks/release" },
      }),
      expect.objectContaining({
        type: "agent.rakazo",
        config: expect.objectContaining({ agentId: "agent-one" }),
      }),
    ]),
  );
  expect(rpcMock.bots.list).toHaveBeenCalled();
});

it("shows a recoverable error when the workflow list request fails", async () => {
  rpcMock.workflows.list.mockRejectedValueOnce(new Error("offline"));
  await mount();

  expect(container.textContent).toContain("offline");
  await click("Try again");
  expect(rpcMock.workflows.list).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("No workflows yet");
});
