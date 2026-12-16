import type { BackgroundJob, JobPublisher, JobTransaction } from "@rakazo/adapter-kit";
import { WorkflowDefinitionSchema } from "@rakazo/contracts";
import { WorkflowRetryableError } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createWorkflow,
  createWorkflowRun,
  getWorkflowRun,
  publishWorkflow,
  requestWorkflowRunCancellation,
  runAsTenant,
  updateWorkflowDraft,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentGateway } from "./agent-gateway.js";
import { createWorkflowEngine } from "./engine.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

function testJobs() {
  const scheduled: BackgroundJob[] = [];
  const jobs: JobPublisher = {
    enqueue: async (job) => {
      scheduled.push(job);
    },
    enqueueIn: async (_tx: JobTransaction, job) => {
      scheduled.push(job);
    },
    enqueueManyIn: async (_tx: JobTransaction, items) => {
      scheduled.push(...items);
    },
    cancelIn: async () => undefined,
    cancel: async () => undefined,
    close: async () => undefined,
  };
  return { jobs, scheduled };
}

describePostgres("workflow engine (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `workflow-engine-org-${suffix}`;
  const spaceId = `workflow-engine-space-${suffix}`;
  const userId = `workflow-engine-user-${suffix}`;
  const tenant = { spaceId, userId };
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    await system.user.create({
      data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: false },
    });
    await system.organization.create({
      data: {
        id: organizationId,
        name: organizationId,
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await system.space.create({ data: { id: spaceId, organizationId, name: spaceId } });
  });

  afterAll(async () => {
    if (!db) return;
    await system.organization.deleteMany({ where: { id: organizationId } });
    await system.user.deleteMany({ where: { id: userId } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function createRun(
    definitionValue: unknown,
    clientNonce: string,
    input: Record<string, unknown> = {},
  ) {
    const definition = WorkflowDefinitionSchema.parse(definitionValue);
    const workflow = await runAsTenant(tenant, () =>
      createWorkflow(db.prisma, { ...tenant, name: `Engine ${clientNonce}` }),
    );
    const draft = await runAsTenant(tenant, () =>
      updateWorkflowDraft(db.prisma, {
        ...tenant,
        id: workflow.id,
        expectedUpdatedAt: new Date(workflow.updatedAt),
        definition,
        layout: { nodes: {} },
      }),
    );
    if (!draft || draft === "conflict") throw new Error("Could not persist workflow draft");
    const published = await runAsTenant(tenant, () =>
      publishWorkflow(db.prisma, {
        ...tenant,
        id: workflow.id,
        expectedUpdatedAt: new Date(draft.updatedAt),
      }),
    );
    if (!published || published === "conflict") throw new Error("Could not publish workflow");
    const jobPublisher = testJobs();
    const run = await runAsTenant(tenant, () =>
      createWorkflowRun(db.prisma, {
        ...tenant,
        workflowId: workflow.id,
        clientNonce,
        input,
        jobs: jobPublisher.jobs,
      }),
    );
    if (!run) throw new Error("Could not create workflow run");
    return { run, ...jobPublisher };
  }

  async function readRun(runId: string) {
    return runAsTenant(tenant, () => getWorkflowRun(db.prisma, spaceId, runId));
  }

  async function waitForRun(runId: string, status: "COMPLETED" | "FAILED" | "CANCELLED") {
    await vi.waitFor(
      async () => {
        const current = await readRun(runId);
        expect(
          current?.status,
          JSON.stringify(current?.nodes.map(({ nodeId, status }) => ({ nodeId, status }))),
        ).toBe(status);
      },
      { timeout: 8_000, interval: 25 },
    );
    const run = await readRun(runId);
    if (!run) throw new Error("Workflow run disappeared");
    return run;
  }

  it("runs branches concurrently, retries an idempotent failure, and merges persisted outputs", async () => {
    const definition = {
      schemaVersion: 1,
      nodes: [
        { id: "manual", type: "trigger.manual", config: {} },
        { id: "parallel", type: "logic.parallel", config: { branches: 2 } },
        {
          id: "first",
          type: "executor.http_request",
          execution: { timeoutSeconds: 5, maxAttempts: 2, retryDelaySeconds: 0 },
          config: { method: "GET", url: "https://example.com" },
        },
        {
          id: "second",
          type: "executor.http_request",
          config: { method: "GET", url: "https://example.com" },
        },
        { id: "merge", type: "logic.merge", config: { mode: "wait_all" } },
      ],
      edges: [
        { id: "e1", source: "manual", sourcePort: "out", target: "parallel", targetPort: "in" },
        {
          id: "e2",
          source: "parallel",
          sourcePort: "branch-1",
          target: "first",
          targetPort: "in",
        },
        {
          id: "e3",
          source: "parallel",
          sourcePort: "branch-2",
          target: "second",
          targetPort: "in",
        },
        { id: "e4", source: "first", sourcePort: "out", target: "merge", targetPort: "in" },
        { id: "e5", source: "second", sourcePort: "out", target: "merge", targetPort: "in" },
      ],
    };
    const { run } = await createRun(definition, `parallel-${Date.now()}`, {
      request: "build",
      variables: { branch: "main" },
    });
    const bothEntered = deferred<void>();
    const release = deferred<void>();
    const entered = new Set<string>();
    const attempts = new Map<string, number>();
    let active = 0;
    let maxActive = 0;
    const engine = createWorkflowEngine({
      prisma: db.prisma,
      jobs: testJobs().jobs,
      executors: {
        "executor.http_request": async ({
          node,
          runInput,
          variables,
          predecessorOutputs,
          workflow,
        }) => {
          expect(variables).toEqual({ branch: "main" });
          expect([...predecessorOutputs.keys()]).toContain("parallel");
          expect(workflow).toEqual({
            id: run.workflowId,
            runId: run.id,
            version: run.workflowVersion,
            triggerSource: "manual",
          });
          const attempt = (attempts.get(node.id) ?? 0) + 1;
          attempts.set(node.id, attempt);
          if (node.id === "first" && attempt > 1)
            return { output: { result: "retried", request: runInput.request } };
          active += 1;
          maxActive = Math.max(maxActive, active);
          entered.add(node.id);
          if (entered.has("first") && entered.has("second")) bothEntered.resolve();
          await bothEntered.promise;
          if (node.id === "first") {
            active -= 1;
            throw new WorkflowRetryableError("Temporary request failure");
          }
          await release.promise;
          active -= 1;
          return { output: { result: "parallel", request: runInput.request } };
        },
      },
    });
    try {
      const execution = engine.continueRun(run.id);
      await vi.waitFor(() => expect(entered.size).toBe(2), { timeout: 5_000, interval: 20 });
      expect(maxActive).toBe(2);
      const backupContinued = await Promise.race([
        engine.continueRun(run.id).then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ]);
      expect(backupContinued).toBe(true);
      release.resolve();
      await execution;
      const completed = await waitForRun(run.id, "COMPLETED");
      expect(completed.nodes.map(({ status }) => status)).toEqual([
        "COMPLETED",
        "COMPLETED",
        "COMPLETED",
        "COMPLETED",
        "COMPLETED",
      ]);
      expect(completed.nodes.find(({ nodeId }) => nodeId === "first")?.attemptRecords).toHaveLength(
        2,
      );
      expect(completed.output).toMatchObject({
        merge: {
          sources: {
            first: { result: "retried", request: "build" },
            second: { result: "parallel", request: "build" },
          },
        },
      });
      expect(completed.events.map(({ type }) => type)).toContain("node.retry_scheduled");
    } finally {
      release.resolve();
      await engine.stop();
    }
  });

  it("persists a wait, releases its lease, and resumes from the durable wake time", async () => {
    const { run, jobs, scheduled } = await createRun(
      {
        schemaVersion: 1,
        nodes: [
          { id: "manual", type: "trigger.manual", config: {} },
          { id: "wait", type: "logic.wait", config: { durationSeconds: 5 } },
        ],
        edges: [
          { id: "edge", source: "manual", sourcePort: "out", target: "wait", targetPort: "in" },
        ],
      },
      `wait-${Date.now()}`,
    );
    const engine = createWorkflowEngine({ prisma: db.prisma, jobs });
    try {
      await engine.continueRun(run.id);
      await vi.waitFor(
        async () => {
          const current = await readRun(run.id);
          expect(current?.nodes.find(({ nodeId }) => nodeId === "wait")?.status).toBe("WAITING");
        },
        { timeout: 5_000, interval: 25 },
      );
      await vi.waitFor(
        async () => {
          const waitingNode = await runAsTenant(tenant, () =>
            db.prisma.workflowNodeRun.findUnique({
              where: { workflowRunId_nodeId: { workflowRunId: run.id, nodeId: "wait" } },
              select: { wakeAt: true },
            }),
          );
          expect(waitingNode?.wakeAt).toBeInstanceOf(Date);
          const waitJob = scheduled.find(
            (job) =>
              job.name === "workflow.continue" &&
              job.availableAt !== undefined &&
              job.availableAt.getTime() === waitingNode?.wakeAt?.getTime(),
          );
          expect(
            waitJob,
            JSON.stringify(
              scheduled.map((job) => ({ name: job.name, availableAt: job.availableAt })),
            ),
          ).toBeDefined();
        },
        { timeout: 2_000, interval: 25 },
      );
      await vi.waitFor(
        async () => {
          const due = scheduled.find(
            (job) =>
              job.name === "workflow.continue" && (job.availableAt ?? new Date(0)) <= new Date(),
          );
          if (due) await engine.continueRun(run.id);
          expect((await readRun(run.id))?.status).toBe("COMPLETED");
        },
        { timeout: 8_000, interval: 30 },
      );
      const resumed = await readRun(run.id);
      expect(resumed?.nodes.find(({ nodeId }) => nodeId === "wait")).toMatchObject({
        status: "COMPLETED",
        attempts: 1,
      });
    } finally {
      await engine.stop();
    }
  });

  it("cancels an active step and records the attempt as cancelled", async () => {
    const { run, jobs } = await createRun(
      {
        schemaVersion: 1,
        nodes: [
          { id: "manual", type: "trigger.manual", config: {} },
          {
            id: "request",
            type: "executor.http_request",
            config: { method: "GET", url: "https://example.com" },
          },
        ],
        edges: [
          { id: "edge", source: "manual", sourcePort: "out", target: "request", targetPort: "in" },
        ],
      },
      `cancel-${Date.now()}`,
    );
    const entered = deferred<void>();
    const engine = createWorkflowEngine({
      prisma: db.prisma,
      jobs,
      executors: {
        "executor.http_request": ({ signal }) =>
          new Promise((_resolve, reject) => {
            entered.resolve();
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      },
    });
    try {
      const execution = engine.continueRun(run.id);
      await entered.promise;
      await runAsTenant(tenant, () =>
        requestWorkflowRunCancellation(db.prisma, spaceId, run.id, jobs),
      );
      engine.cancel(run.id);
      await execution;
      const cancelled = await waitForRun(run.id, "CANCELLED");
      expect(cancelled.nodes.find(({ nodeId }) => nodeId === "request")).toMatchObject({
        status: "CANCELLED",
        attemptRecords: [{ status: "CANCELLED" }],
      });
    } finally {
      await engine.stop();
    }
  });

  it("persists an oversized node input as a failure instead of leaving the run active", async () => {
    const { run } = await createRun(
      {
        schemaVersion: 1,
        nodes: [{ id: "manual", type: "trigger.manual", config: {} }],
        edges: [],
      },
      `oversized-${Date.now()}`,
      { payload: "x".repeat(128 * 1024 + 1) },
    );
    const engine = createWorkflowEngine({ prisma: db.prisma, jobs: testJobs().jobs });
    try {
      await engine.continueRun(run.id);
      const failed = await waitForRun(run.id, "FAILED");
      expect(failed.nodes[0]).toMatchObject({
        nodeId: "manual",
        status: "FAILED",
        attempts: 0,
        error: "Node input exceeded the 128 KB execution limit",
      });
    } finally {
      await engine.stop();
    }
  });

  it("fails a timed out step and does not rerun an uncertain step after worker recovery", async () => {
    const { run } = await createRun(
      {
        schemaVersion: 1,
        nodes: [
          { id: "manual", type: "trigger.manual", config: {} },
          {
            id: "request",
            type: "executor.http_request",
            config: { method: "GET", url: "https://example.com", timeoutSeconds: 1 },
          },
        ],
        edges: [
          { id: "edge", source: "manual", sourcePort: "out", target: "request", targetPort: "in" },
        ],
      },
      `timeout-${Date.now()}`,
    );
    const started = deferred<void>();
    const engine = createWorkflowEngine({
      prisma: db.prisma,
      jobs: testJobs().jobs,
      executors: {
        "executor.http_request": ({ signal }) =>
          new Promise((_resolve, reject) => {
            started.resolve();
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      },
    });
    try {
      await engine.continueRun(run.id);
      await started.promise;
      const failed = await waitForRun(run.id, "FAILED");
      expect(failed.nodes.find(({ nodeId }) => nodeId === "request")).toMatchObject({
        status: "FAILED",
        attempts: 1,
        error: "Workflow step timed out",
      });
    } finally {
      await engine.stop();
    }
  });

  it("resumes an agent that finishes before its scheduled timeout", async () => {
    const { run } = await createRun(
      {
        schemaVersion: 1,
        nodes: [
          { id: "manual", type: "trigger.manual", config: {} },
          { id: "chief", type: "agent.rakazo_chief", config: { instructions: "Say hello" } },
        ],
        edges: [
          { id: "edge", source: "manual", sourcePort: "out", target: "chief", targetPort: "in" },
        ],
      },
      `agent-resume-${Date.now()}`,
    );
    const reference = {
      spaceId,
      workflowRunId: run.id,
      nodeId: "chief",
      agentId: "chief-bot",
      taskId: "chief-task",
      runId: "chief-run",
    };
    let completed = false;
    const result = {
      reference,
      agentName: "Chief",
      status: "COMPLETED" as const,
      responseText: "Hello World",
      durationMs: 2_000,
      delegations: [],
    };
    const gateway: AgentGateway = {
      start: async () => ({ ...result, status: "QUEUED", responseText: undefined }),
      get: async () =>
        completed ? result : { ...result, status: "RUNNING", responseText: undefined },
      cancel: async () => true,
      cancelAttempt: async () => true,
    };
    const engine = createWorkflowEngine({
      prisma: db.prisma,
      jobs: testJobs().jobs,
      agentGateway: gateway,
    });
    try {
      await engine.continueRun(run.id);
      expect((await readRun(run.id))?.nodes.find(({ nodeId }) => nodeId === "chief")?.status).toBe(
        "WAITING",
      );

      completed = true;
      await engine.continueRun(run.id);

      const finished = await waitForRun(run.id, "COMPLETED");
      expect(finished.nodes.find(({ nodeId }) => nodeId === "chief")?.output).toMatchObject({
        responseText: "Hello World",
      });
    } finally {
      await engine.stop();
    }
  });

  it("marks an interrupted external step failed and keeps it from executing twice", async () => {
    const { run } = await createRun(
      {
        schemaVersion: 1,
        nodes: [
          { id: "manual", type: "trigger.manual", config: {} },
          {
            id: "request",
            type: "executor.http_request",
            config: { method: "POST", url: "https://example.com" },
          },
        ],
        edges: [
          { id: "edge", source: "manual", sourcePort: "out", target: "request", targetPort: "in" },
        ],
      },
      `recover-${Date.now()}`,
    );
    await runAsTenant(tenant, () =>
      db.prisma.$transaction(async (tx) => {
        const startedAt = new Date(Date.now() - 120_000);
        await tx.workflowRun.update({
          where: { id: run.id },
          data: { status: "RUNNING", startedAt },
        });
        await tx.$executeRaw`
          INSERT INTO "leases" ("key", "fence", "expiresAt")
          VALUES (${`workflow-run:${run.id}`}, nextval('leases_fence_seq'), ${new Date(Date.now() - 60_000)})
          ON CONFLICT ("key") DO UPDATE SET "expiresAt" = EXCLUDED."expiresAt"
        `;
        const history = [
          {
            attempt: 1,
            status: "RUNNING" as const,
            input: {},
            output: null,
            error: null,
            logs: [],
            startedAt: startedAt.toISOString(),
            completedAt: null,
            durationMs: null,
          },
        ];
        const node = await tx.workflowNodeRun.update({
          where: { workflowRunId_nodeId: { workflowRunId: run.id, nodeId: "request" } },
          data: { status: "RUNNING", history, startedAt },
        });
        expect(node.history).toEqual(history);
      }),
    );
    let calls = 0;
    const engine = createWorkflowEngine({
      prisma: db.prisma,
      jobs: testJobs().jobs,
      executors: {
        "executor.http_request": async () => {
          calls += 1;
          return { output: {} };
        },
      },
    });
    try {
      await engine.continueRun(run.id);
      await engine.continueRun(run.id);
      const recovered = await readRun(run.id);
      expect(recovered?.status).toBe("FAILED");
      expect(recovered?.nodes.find(({ nodeId }) => nodeId === "request")).toMatchObject({
        status: "FAILED",
        attempts: 1,
      });
      expect(calls).toBe(0);
    } finally {
      await engine.stop();
    }
  });
});
