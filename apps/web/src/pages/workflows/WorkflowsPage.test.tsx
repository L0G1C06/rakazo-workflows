// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { Workflow } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const rpcMock = vi.hoisted(() => ({
  workflows: {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
  },
}));

vi.mock("../../lib/query/rpc", () => ({
  rpc: rpcMock,
  rpcForSpace: () => rpcMock,
  createSpaceRpc: () => rpcMock,
  selectedSpaceId: () => "space-workflows",
}));

import { WorkflowsPage } from "./WorkflowsPage";

let queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let workflows: Workflow[] = [];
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
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  workflows = [];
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
      }: {
        workflowId: string;
        name: string;
        description: string;
      }) => {
        const updated = {
          ...workflows[0]!,
          name,
          description,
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
              <Route path="/app/workflows/:workflowId" element={<WorkflowsPage />} />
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

async function fill(label: string, value: string) {
  const fieldLabel = [...document.querySelectorAll("label")].find(
    (node) => node.textContent?.trim() === label,
  );
  const field = fieldLabel && document.getElementById(fieldLabel.htmlFor);
  if (!(field instanceof HTMLInputElement)) throw new Error(`Missing ${label} input`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("creates, reads, updates, and deletes a workflow through the RPC procedures", async () => {
  await mount();
  expect(container.textContent).toContain("No workflows yet");
  expect(container.querySelector('[data-testid="bot-route"]')).toBeNull();

  await click("Create workflow");
  await fill("Name", "  CI pipeline  ");
  await click("Create");

  await act(flush);
  expect(container.textContent).toContain("CI pipeline");
  expect(rpcMock.workflows.create).toHaveBeenCalledExactlyOnceWith({ name: "CI pipeline" });
  expect(rpcMock.workflows.get.mock.calls[0]?.[0]).toEqual({ workflowId: "workflow-one" });

  await click("Edit");
  await fill("Name", "Release pipeline");
  await fill("Description", "Build and validate a release");
  await click("Save");

  expect(container.textContent).toContain("Build and validate a release");
  expect(rpcMock.workflows.update.mock.calls[0]?.[0]).toEqual({
    workflowId: "workflow-one",
    expectedUpdatedAt: "2026-12-16T10:00:00.000Z",
    name: "Release pipeline",
    description: "Build and validate a release",
  });

  await click("Delete workflow");
  await click("Delete");
  expect(container.textContent).toContain("No workflows yet");
  expect(rpcMock.workflows.remove.mock.calls[0]?.[0]).toEqual({ workflowId: "workflow-one" });
});

it("shows a recoverable error when the workflow list request fails", async () => {
  rpcMock.workflows.list.mockRejectedValueOnce(new Error("offline"));
  await mount();

  expect(container.textContent).toContain("offline");
  await click("Try again");
  expect(rpcMock.workflows.list).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("No workflows yet");
});
