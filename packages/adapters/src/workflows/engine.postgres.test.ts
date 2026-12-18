import type { BackgroundJob, JobPublisher, JobTransaction } from "@rakazo/adapter-kit";
import type { AgentExecutionInput, AgentExecutionOutput } from "@rakazo/contracts";
import { WorkflowDefinitionSchema } from "@rakazo/contracts";
import { WorkflowRetryableError } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  answerWorkflowHumanInteraction,
  asSystem,
  createDb,
  createWorkflow,
  createWorkflowRun,
  getWorkflowRun,
  listWorkflows,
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
  const memberUserId = `${userId}-member-only`;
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
    await system.member.create({
      data: {
        id: `${userId}-member`,
        organizationId,
        userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await system.space.create({ data: { id: spaceId, organizationId, name: spaceId } });
    await system.spaceMember.create({
      data: {
        id: `${userId}-space-member`,
        organizationId,
        spaceId,
        userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await system.user.create({
      data: {
        id: memberUserId,
        name: memberUserId,
        email: `${memberUserId}@rakazo.test`,
        emailVerified: false,
      },
    });
    await system.member.create({
      data: {
        id: `${memberUserId}-member`,
        organizationId,
        userId: memberUserId,
        role: "member",
        createdAt: new Date(),
      },
    });
    await system.spaceMember.create({
      data: {
        id: `${memberUserId}-space-member`,
        organizationId,
        spaceId,
        userId: memberUserId,
        role: "member",
        createdAt: new Date(),
      },
    });
  });

  afterAll(async () => {
    if (!db) return;
    await system.organization.deleteMany({ where: { id: organizationId } });
    await system.user.deleteMany({ where: { id: { in: [userId, memberUserId] } } });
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
            spaceId,
            userId,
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
      await vi.waitFor(
        async () => expect(entered.size, JSON.stringify(await readRun(run.id))).toBe(2),
        { timeout: 5_000, interval: 20 },
      );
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

  it("pauses for validated human input, releases its lease, and resumes the same run", async () => {
    const { run, jobs } = await createRun(
      {
        schemaVersion: 1,
        nodes: [
          { id: "manual", type: "trigger.manual", config: {} },
          {
            id: "ask",
            type: "human.user_input",
            config: {
              title: "Choose a cache",
              description: "Which service should this workflow configure?",
              instructions: "Choose one service.",
              fields: [
                {
                  id: "service",
                  label: "Service",
                  type: "single_select",
                  description: "",
                  required: true,
                  options: ["redis", "memcached"],
                },
              ],
            },
          },
        ],
        edges: [{ id: "e1", source: "manual", target: "ask" }],
      },
      `human-input-${Date.now()}`,
    );
    const engine = createWorkflowEngine({ prisma: db.prisma, jobs });
    let restartedEngine: ReturnType<typeof createWorkflowEngine> | undefined;
    try {
      await engine.continueRun(run.id);
      const waiting = await readRun(run.id);
      expect(waiting?.status).toBe("WAITING_HUMAN");
      expect(waiting?.nodes.find(({ nodeId }) => nodeId === "ask")?.status).toBe("WAITING");
      expect(waiting?.interactions).toMatchObject([
        {
          nodeId: "ask",
          iteration: 1,
          type: "user_input",
          status: "AWAITING_RESPONSE",
          title: "Choose a cache",
          fields: [{ id: "service", type: "single_select" }],
        },
      ]);
      expect(
        await runAsTenant(
          tenant,
          async () =>
            (await listWorkflows(db.prisma, spaceId)).find(({ id }) => id === run.workflowId)
              ?.waitingRunCount,
        ),
      ).toBe(1);
      const lease = await system.$queryRaw<Array<{ key: string }>>`
        SELECT "key" FROM "leases" WHERE "key" = ${`workflow-run:${run.id}`}
      `;
      expect(lease).toHaveLength(0);

      const interaction = waiting!.interactions[0]!;
      const invalid = await runAsTenant(tenant, () =>
        answerWorkflowHumanInteraction(db.prisma, {
          spaceId,
          userId,
          interactionId: interaction.id,
          comment: "",
          values: { service: "postgres" },
          jobs,
        }),
      );
      expect(invalid.kind).toBe("invalid");
      const outsider = await runAsTenant({ spaceId, userId: `${userId}-outsider` }, () =>
        answerWorkflowHumanInteraction(db.prisma, {
          spaceId,
          userId: `${userId}-outsider`,
          interactionId: interaction.id,
          comment: "",
          values: { service: "redis" },
          jobs,
        }),
      );
      expect(outsider.kind).toBe("forbidden");

      const answered = await runAsTenant(tenant, () =>
        answerWorkflowHumanInteraction(db.prisma, {
          spaceId,
          userId,
          interactionId: interaction.id,
          comment: "Use Redis for local caching.",
          values: { service: "redis" },
          jobs,
        }),
      );
      expect(answered).toMatchObject({ kind: "answered", completed: true });
      await engine.stop();
      restartedEngine = createWorkflowEngine({ prisma: db.prisma, jobs });
      await restartedEngine.continueRun(run.id);
      const completed = await readRun(run.id);
      expect(completed?.status).toBe("COMPLETED");
      expect(
        await runAsTenant(
          tenant,
          async () =>
            (await listWorkflows(db.prisma, spaceId)).find(({ id }) => id === run.workflowId)
              ?.waitingRunCount,
        ),
      ).toBe(0);
      expect(completed?.output.ask).toMatchObject({ values: { service: "redis" } });
      expect(completed?.interactions[0]).toMatchObject({
        status: "RESPONDED",
        responses: [{ userName: userId, values: { service: "redis" } }],
      });
      expect(completed?.events.map(({ type }) => type)).toContain("human.response_completed");
      const duplicate = await runAsTenant(tenant, () =>
        answerWorkflowHumanInteraction(db.prisma, {
          spaceId,
          userId,
          interactionId: interaction.id,
          comment: "duplicate",
          values: { service: "redis" },
          jobs,
        }),
      );
      expect(duplicate.kind).toBe("completed");
    } finally {
      await engine.stop();
      await restartedEngine?.stop();
    }
  });

  it("enforces the approval policy and persists the authorized decision", async () => {
    const { run, jobs } = await createRun(
      {
        schemaVersion: 1,
        nodes: [
          { id: "manual", type: "trigger.manual", config: {} },
          {
            id: "approval",
            type: "human.approval",
            config: {
              title: "Approve release",
              message: "Approve the release to continue.",
              approverPolicy: "space_owners",
            },
          },
        ],
        edges: [{ id: "start", source: "manual", target: "approval" }],
      },
      `owner-approval-${Date.now()}`,
    );
    const engine = createWorkflowEngine({ prisma: db.prisma, jobs });
    try {
      await engine.continueRun(run.id);
      const interaction = (await readRun(run.id))!.interactions[0]!;
      const memberDecision = await runAsTenant({ spaceId, userId: memberUserId }, () =>
        answerWorkflowHumanInteraction(db.prisma, {
          spaceId,
          userId: memberUserId,
          interactionId: interaction.id,
          decision: "approve",
          comment: "Looks good.",
          values: {},
          jobs,
        }),
      );
      expect(memberDecision.kind).toBe("forbidden");
      const ownerDecision = await runAsTenant(tenant, () =>
        answerWorkflowHumanInteraction(db.prisma, {
          spaceId,
          userId,
          interactionId: interaction.id,
          decision: "approve",
          comment: "Approved for release.",
          values: {},
          jobs,
        }),
      );
      expect(ownerDecision).toMatchObject({ kind: "answered", completed: true });
      await engine.continueRun(run.id);
      const completed = await readRun(run.id);
      expect(completed?.status).toBe("COMPLETED");
      expect(completed?.output.approval).toMatchObject({ decision: "approved" });
    } finally {
      await engine.stop();
    }
  });

  it("cancels a run waiting for a human and closes its pending request", async () => {
    const { run, jobs } = await createRun(
      {
        schemaVersion: 1,
        nodes: [
          { id: "manual", type: "trigger.manual", config: {} },
          {
            id: "ask",
            type: "human.user_input",
            config: {
              title: "Provide details",
              description: "Provide the requested workflow details.",
              fields: [
                {
                  id: "answer",
                  label: "Answer",
                  type: "short_text",
                  description: "",
                  required: true,
                  options: [],
                },
              ],
            },
          },
        ],
        edges: [{ id: "start", source: "manual", target: "ask" }],
      },
      `cancel-human-${Date.now()}`,
    );
    const engine = createWorkflowEngine({ prisma: db.prisma, jobs });
    try {
      await engine.continueRun(run.id);
      const waiting = (await readRun(run.id))!;
      expect(waiting.status, JSON.stringify(waiting)).toBe("WAITING_HUMAN");
      expect(
        await runAsTenant(tenant, () =>
          requestWorkflowRunCancellation(db.prisma, spaceId, run.id, jobs),
        ),
      ).toBe("requested");
      await engine.continueRun(run.id);
      const cancelled = await readRun(run.id);
      expect(cancelled?.status).toBe("CANCELLED");
      expect(cancelled?.interactions[0]?.status).toBe("CANCELLED");
      expect(cancelled?.events.map(({ type }) => type)).toContain("human.cancelled");
    } finally {
      await engine.stop();
    }
  });

  it("expires an interaction and fails the workflow durably", async () => {
    const { run, jobs } = await createRun(
      {
        schemaVersion: 1,
        nodes: [
          { id: "manual", type: "trigger.manual", config: {} },
          {
            id: "ask",
            type: "human.user_input",
            config: {
              title: "Short lived request",
              description: "Provide the requested workflow details.",
              timeoutSeconds: 60,
              fields: [
                {
                  id: "answer",
                  label: "Answer",
                  type: "short_text",
                  description: "",
                  required: true,
                  options: [],
                },
              ],
            },
          },
        ],
        edges: [{ id: "start", source: "manual", target: "ask" }],
      },
      `expire-human-${Date.now()}`,
    );
    const engine = createWorkflowEngine({ prisma: db.prisma, jobs });
    try {
      await engine.continueRun(run.id);
      const waiting = (await readRun(run.id))!;
      const interaction = waiting.interactions[0]!;
      await runAsTenant(tenant, () =>
        db.prisma.workflowHumanInteraction.update({
          where: { id: interaction.id },
          data: { expiresAt: new Date(Date.now() - 1_000) },
        }),
      );
      await engine.continueRun(run.id);
      const expired = await readRun(run.id);
      expect(expired?.status, JSON.stringify(expired)).toBe("FAILED");
      expect(expired?.interactions[0]?.status).toBe("EXPIRED");
      expect(expired?.nodes.find(({ nodeId }) => nodeId === "ask")?.status).toBe("FAILED");
      expect(expired?.events.map(({ type }) => type)).toContain("human.expired");
    } finally {
      await engine.stop();
    }
  });

  it("routes rejected approvals and reviews through their rejected output", async () => {
    const cases = [
      {
        node: {
          id: "human",
          type: "human.approval",
          config: {
            title: "Approve change",
            message: "Approve or reject this change.",
            onReject: "continue",
          },
        },
        decision: "reject" as const,
      },
      {
        node: {
          id: "human",
          type: "human.review",
          config: { title: "Review change", instructions: "Review the change." },
        },
        decision: "reject" as const,
      },
    ];
    for (const [index, testCase] of cases.entries()) {
      const { run, jobs } = await createRun(
        {
          schemaVersion: 1,
          nodes: [
            { id: "manual", type: "trigger.manual", config: {} },
            testCase.node,
            { id: "accepted", type: "logic.merge", config: {} },
            { id: "rejected", type: "logic.merge", config: {} },
          ],
          edges: [
            { id: "start", source: "manual", target: "human" },
            { id: "approve", source: "human", sourcePort: "approved", target: "accepted" },
            { id: "reject", source: "human", sourcePort: "rejected", target: "rejected" },
          ],
        },
        `reject-human-${index}-${Date.now()}`,
      );
      const engine = createWorkflowEngine({ prisma: db.prisma, jobs });
      try {
        await engine.continueRun(run.id);
        const waiting = await readRun(run.id);
        expect(waiting?.status, JSON.stringify(waiting)).toBe("WAITING_HUMAN");
        const interaction = waiting!.interactions[0]!;
        await runAsTenant(tenant, () =>
          answerWorkflowHumanInteraction(db.prisma, {
            spaceId,
            userId,
            interactionId: interaction.id,
            decision: testCase.decision,
            comment: "Do not proceed.",
            values: {},
            jobs,
          }),
        );
        await engine.continueRun(run.id);
        const completed = await readRun(run.id);
        expect(completed?.status).toBe("COMPLETED");
        expect(completed?.nodes.find(({ nodeId }) => nodeId === "accepted")?.status).toBe(
          "SKIPPED",
        );
        expect(completed?.nodes.find(({ nodeId }) => nodeId === "rejected")?.status).toBe(
          "COMPLETED",
        );
      } finally {
        await engine.stop();
      }
    }
  });

  it("runs review feedback cycles through the same agent node and workflow run", async () => {
    const { run, jobs } = await createRun(
      {
        schemaVersion: 1,
        nodes: [
          { id: "manual", type: "trigger.manual", config: {} },
          {
            id: "agent",
            type: "agent.rakazo",
            config: { agentId: "agent-reviewer", instructions: "Prepare a deployment plan." },
          },
          {
            id: "review",
            type: "human.review",
            config: { title: "Review deployment plan", instructions: "Check the plan." },
          },
        ],
        edges: [
          { id: "start", source: "manual", target: "agent" },
          { id: "review", source: "agent", target: "review" },
        ],
      },
      `review-cycle-${Date.now()}`,
    );
    const agentInputs: AgentExecutionInput[] = [];
    const references = new Map<string, AgentExecutionOutput["reference"]>();
    const gateway: AgentGateway = {
      async start(input) {
        agentInputs.push(input);
        const reference = {
          spaceId,
          workflowRunId: run.id,
          nodeId: input.nodeId,
          agentId: "agent-reviewer",
          taskId: `task-${input.attempt}`,
          runId: `agent-run-${input.attempt}`,
        };
        references.set(reference.taskId, reference);
        return {
          reference,
          agentName: "Deployment agent",
          status: "QUEUED",
          durationMs: null,
          delegations: [],
        };
      },
      async get(reference) {
        return {
          reference,
          agentName: "Deployment agent",
          status: "COMPLETED",
          responseText: `Deployment plan revision ${reference.taskId}`,
          durationMs: 50,
          delegations: [],
        };
      },
      async cancel() {
        return true;
      },
      async cancelAttempt() {
        return true;
      },
    };
    const engine = createWorkflowEngine({ prisma: db.prisma, jobs, agentGateway: gateway });
    try {
      await engine.continueRun(run.id);
      const firstRequest = (await readRun(run.id))?.interactions[0];
      expect(firstRequest).toMatchObject({
        iteration: 1,
        type: "review",
        status: "AWAITING_RESPONSE",
      });

      await runAsTenant(tenant, () =>
        answerWorkflowHumanInteraction(db.prisma, {
          spaceId,
          userId,
          interactionId: firstRequest!.id,
          decision: "changes",
          comment: "Use a non-root container and include a health check.",
          values: {},
          jobs,
        }),
      );
      await engine.continueRun(run.id);
      const secondRequest = (await readRun(run.id))?.interactions.find(
        ({ iteration }) => iteration === 2,
      );
      expect(secondRequest, JSON.stringify(await readRun(run.id))).toMatchObject({
        iteration: 2,
        type: "review",
        status: "AWAITING_RESPONSE",
      });
      expect(agentInputs).toHaveLength(2);
      const reviewSource = agentInputs[1]?.inputs.workflowContext;
      expect(reviewSource).toMatchObject({
        sources: [
          expect.objectContaining({
            nodeId: "review",
            output: {
              decision: "changes",
              comment: "Use a non-root container and include a health check.",
              iteration: 1,
            },
          }),
        ],
      });

      await runAsTenant(tenant, () =>
        answerWorkflowHumanInteraction(db.prisma, {
          spaceId,
          userId,
          interactionId: secondRequest!.id,
          decision: "accept",
          comment: "Looks good.",
          values: {},
          jobs,
        }),
      );
      await engine.continueRun(run.id);
      const completed = await readRun(run.id);
      expect(completed?.id).toBe(run.id);
      expect(completed?.status).toBe("COMPLETED");
      expect(completed?.interactions.map(({ iteration }) => iteration)).toEqual([1, 2]);
      expect(completed?.nodes.find(({ nodeId }) => nodeId === "agent")?.attempts).toBe(2);
    } finally {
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
    const running = { ...result };
    delete (running as Partial<typeof result>).responseText;
    const gateway: AgentGateway = {
      start: async () => ({ ...running, status: "QUEUED" }),
      get: async () => (completed ? result : { ...running, status: "RUNNING" }),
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
      const waiting = await readRun(run.id);
      expect(
        waiting?.nodes.find(({ nodeId }) => nodeId === "chief")?.status,
        JSON.stringify(waiting),
      ).toBe("WAITING");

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
