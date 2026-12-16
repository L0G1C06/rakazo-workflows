import type { BackgroundJob, JobPublisher, JobTransaction } from "@rakazo/adapter-kit";
import type { AgentExecutionInput } from "@rakazo/contracts";
import { FIRST_BOT_SPAWN_KEY } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessage,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRakazoAgentGateway } from "./agent-gateway.js";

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

describePostgres("Rakazo workflow agent gateway (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `workflow-agent-org-${suffix}`;
  const spaceId = `workflow-agent-space-${suffix}`;
  const userId = `workflow-agent-user-${suffix}`;
  const botId = `workflow-agent-bot-${suffix}`;
  const chiefId = `workflow-agent-chief-${suffix}`;
  const tenant = { spaceId, userId };
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let gateway: ReturnType<typeof createRakazoAgentGateway>;
  let jobs: ReturnType<typeof testJobs>;

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    await system.user.create({
      data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: true },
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
    for (const [id, name, spawnKey] of [
      [botId, "Reviewer", null],
      [chiefId, "Rakazo Chief", FIRST_BOT_SPAWN_KEY],
    ] as const)
      await system.bot.create({
        data: {
          id,
          spaceId,
          userId,
          name,
          color: "#336699",
          spawnKey,
          thread: { create: { spaceId, userId } },
        },
      });
    jobs = testJobs();
    gateway = createRakazoAgentGateway({
      prisma: db.prisma,
      jobs: jobs.jobs,
      events: createThreadEvents(db.prisma),
    });
  });

  afterAll(async () => {
    if (!db) return;
    await system.organization.deleteMany({ where: { id: organizationId } });
    await system.user.deleteMany({ where: { id: userId } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  function input(overrides: Partial<AgentExecutionInput> = {}): AgentExecutionInput {
    return {
      spaceId,
      userId,
      workflowRunId: `workflow-run-${suffix}`,
      nodeId: "agent-node",
      kind: "agent",
      agentId: botId,
      attempt: 1,
      instructions: "Review the requested change",
      context: "",
      inputs: { request: "Review this patch" },
      responseFormat: "json",
      ...overrides,
    };
  }

  it("creates an isolated Rakazo Task and Run idempotently and reads the persisted result", async () => {
    const request = input();
    const first = await runAsTenant(tenant, () => gateway.start(request));
    const replay = await runAsTenant(tenant, () => gateway.start(request));

    expect(replay.reference).toEqual(first.reference);
    expect(first.agentName).toBe("Reviewer");
    expect(jobs.scheduled).toContainEqual(
      expect.objectContaining({ name: "run.continue", payload: { runId: first.reference.runId } }),
    );

    const persisted = await runAsTenant(tenant, async () => {
      const run = await db.prisma.run.findUniqueOrThrow({ where: { id: first.reference.runId } });
      const task = await db.prisma.task.findUniqueOrThrow({
        where: { id: first.reference.taskId },
      });
      const thread = await db.prisma.thread.findUniqueOrThrow({ where: { id: run.threadId } });
      return {
        run,
        task,
        thread,
        messageCount: await db.prisma.message.count({ where: { threadId: run.threadId } }),
      };
    });
    expect(persisted.run).toMatchObject({
      botId,
      userId,
      status: "queued",
      taskId: first.reference.taskId,
    });
    expect(persisted.task).toMatchObject({ botId, userId, status: "queued" });
    expect(persisted.thread).toMatchObject({
      spaceId,
      userId,
      helperBotId: botId,
      memberUserId: userId,
    });
    expect(persisted.messageCount).toBe(1);

    await runAsTenant(tenant, () =>
      createThreadMessage(db.prisma, {
        threadId: persisted.run.threadId,
        role: "bot",
        botId,
        runId: first.reference.runId,
        blocks: [{ kind: "text", text: '{"approved":true}' }],
      }),
    );
    await runAsTenant(tenant, () =>
      db.prisma.run.update({
        where: { id: first.reference.runId },
        data: {
          status: "completed",
          startedAt: new Date(Date.now() - 25),
          completedAt: new Date(),
        },
      }),
    );
    const result = await runAsTenant(tenant, () => gateway.get(first.reference, userId, "json"));
    expect(result).toMatchObject({
      status: "COMPLETED",
      agentName: "Reviewer",
      responseText: '{"approved":true}',
      structuredResponse: { approved: true },
    });
  });

  it("resolves the Chief in the workflow Space and cancels its real Rakazo Run", async () => {
    const started = await runAsTenant(tenant, () =>
      gateway.start(
        input({
          workflowRunId: `chief-run-${suffix}`,
          nodeId: "chief-node",
          kind: "chief",
          agentId: undefined,
        }),
      ),
    );
    expect(started.reference.agentId).toBe(chiefId);
    await expect(
      runAsTenant(tenant, () => gateway.cancel(started.reference, userId)),
    ).resolves.toBe(true);
    const state = await runAsTenant(tenant, async () => ({
      run: await db.prisma.run.findUniqueOrThrow({ where: { id: started.reference.runId } }),
      task: await db.prisma.task.findUniqueOrThrow({ where: { id: started.reference.taskId } }),
    }));
    expect(state.run.status).toBe("cancelled");
    expect(state.task.status).toBe("cancelled");
  });

  it("refuses a bot id that is not visible in the workflow Space", async () => {
    await expect(
      runAsTenant(tenant, () => gateway.start(input({ agentId: `foreign-${suffix}` }))),
    ).rejects.toThrow("missing or unavailable to this Space");
  });
});
