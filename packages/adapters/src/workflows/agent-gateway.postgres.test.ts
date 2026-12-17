import type { BackgroundJob, JobPublisher, JobTransaction } from "@rakazo/adapter-kit";
import type { AgentExecutionInput } from "@rakazo/contracts";
import { FIRST_BOT_SPAWN_KEY } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessage,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { returnHelperOutcome } from "../tasks/background-helpers.js";
import { createRakazoAgentGateway } from "./agent-gateway.js";
import { workflowAgentRunForResult } from "./workflow-agent-wake.js";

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
  const foreignSpaceId = `workflow-agent-foreign-space-${suffix}`;
  const userId = `workflow-agent-user-${suffix}`;
  const botId = `workflow-agent-bot-${suffix}`;
  const chiefId = `workflow-agent-chief-${suffix}`;
  const rodarId = `workflow-agent-rodar-${suffix}`;
  const constanceId = `workflow-agent-constance-${suffix}`;
  const foreignBotId = `workflow-agent-foreign-bot-${suffix}`;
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
    await system.space.create({
      data: { id: foreignSpaceId, organizationId, name: foreignSpaceId },
    });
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
      [rodarId, "RodarBot", null],
      [constanceId, "ConstanceBot", null],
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
    await system.bot.create({
      data: {
        id: foreignBotId,
        spaceId: foreignSpaceId,
        userId,
        name: "Foreign agent",
        color: "#336699",
        thread: { create: { spaceId: foreignSpaceId, userId } },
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
    const root = await runAsTenant(tenant, () =>
      db.prisma.run.findUniqueOrThrow({ where: { id: started.reference.runId } }),
    );
    const helperThread = await runAsTenant(tenant, () =>
      system.thread.create({
        data: { spaceId, userId, helperBotId: rodarId },
        select: { id: true },
      }),
    );
    const helperTask = await runAsTenant(tenant, () =>
      system.task.create({
        data: {
          spaceId,
          botId: rodarId,
          threadId: helperThread.id,
          userId,
          prompt: "delegate",
          status: "running",
        },
      }),
    );
    const helper = await runAsTenant(tenant, () =>
      system.run.create({
        data: {
          spaceId,
          botId: rodarId,
          threadId: helperThread.id,
          taskId: helperTask.id,
          userId,
          status: "running",
          trigger: BACKGROUND_HELPER_TRIGGER,
          delegatedFromRunId: root.id,
          clientNonce: `cancel-helper-${suffix}`,
        },
      }),
    );
    const resultTask = await runAsTenant(tenant, () =>
      system.task.create({
        data: {
          spaceId,
          botId: chiefId,
          threadId: root.threadId,
          userId,
          prompt: "consolidate",
          status: "running",
        },
      }),
    );
    const resultRun = await runAsTenant(tenant, () =>
      system.run.create({
        data: {
          spaceId,
          botId: chiefId,
          threadId: root.threadId,
          taskId: resultTask.id,
          userId,
          status: "running",
          trigger: HELPER_RESULT_TRIGGER,
          delegatedFromRunId: helper.id,
          clientNonce: `cancel-helper-result-${suffix}`,
        },
      }),
    );
    await expect(
      runAsTenant(tenant, () => gateway.cancel(started.reference, userId)),
    ).resolves.toBe(true);
    const state = await runAsTenant(tenant, async () => ({
      run: await db.prisma.run.findUniqueOrThrow({ where: { id: started.reference.runId } }),
      task: await db.prisma.task.findUniqueOrThrow({ where: { id: started.reference.taskId } }),
      helper: await db.prisma.run.findUniqueOrThrow({ where: { id: helper.id } }),
      helperTask: await db.prisma.task.findUniqueOrThrow({ where: { id: helperTask.id } }),
      resultRun: await db.prisma.run.findUniqueOrThrow({ where: { id: resultRun.id } }),
      resultTask: await db.prisma.task.findUniqueOrThrow({ where: { id: resultTask.id } }),
    }));
    expect(state.run.status).toBe("cancelled");
    expect(state.task.status).toBe("cancelled");
    expect(state.helper.status).toBe("cancelled");
    expect(state.helperTask.status).toBe("cancelled");
    expect(state.resultRun.status).toBe("cancelled");
    expect(state.resultTask.status).toBe("cancelled");
  });

  it("refuses a bot id that is not visible in the workflow Space", async () => {
    await expect(
      runAsTenant(tenant, () => gateway.start(input({ agentId: foreignBotId }))),
    ).rejects.toThrow("missing or unavailable to this Space");
  });

  it("waits for persisted teammate results and returns the Chief's later consolidation", async () => {
    const started = await runAsTenant(tenant, () =>
      gateway.start(
        input({
          workflowRunId: `consolidate-${suffix}`,
          nodeId: "chief-consolidate",
          kind: "chief",
          agentId: undefined,
        }),
      ),
    );
    const root = await runAsTenant(tenant, () =>
      db.prisma.run.findUniqueOrThrow({ where: { id: started.reference.runId } }),
    );
    await runAsTenant(tenant, async () => {
      await db.prisma.run.update({
        where: { id: root.id },
        data: { status: "completed", startedAt: new Date(), completedAt: new Date() },
      });
      await createThreadMessage(db.prisma, {
        threadId: root.threadId,
        role: "bot",
        botId: chiefId,
        runId: root.id,
        blocks: [{ kind: "text", text: "I am checking with the team." }],
      });
    });

    async function delegate(
      agentId: string,
      name: string,
      answer: string,
      status: "completed" | "failed",
    ) {
      const helperThread = await runAsTenant(tenant, () =>
        system.thread.create({
          data: { spaceId, userId, helperBotId: agentId },
          select: { id: true },
        }),
      );
      const helperTask = await runAsTenant(tenant, () =>
        system.task.create({
          data: {
            spaceId,
            botId: agentId,
            threadId: helperThread.id,
            userId,
            prompt: `Explain RODAR using ${name}'s context`,
            status: "queued",
          },
        }),
      );
      const card = await runAsTenant(tenant, () =>
        createThreadMessage(db.prisma, {
          threadId: root.threadId,
          role: "bot",
          botId: chiefId,
          blocks: [
            {
              kind: "subagent",
              agentId: `call-${agentId}`,
              name,
              task: `Explain RODAR using ${name}'s context`,
              status: "running",
            },
          ],
        }),
      );
      const helperRun = await runAsTenant(tenant, () =>
        system.run.create({
          data: {
            spaceId,
            botId: agentId,
            threadId: helperThread.id,
            taskId: helperTask.id,
            userId,
            status,
            trigger: BACKGROUND_HELPER_TRIGGER,
            sourceMessageId: card.id,
            delegatedFromRunId: root.id,
            clientNonce: `delegated-${agentId}-${suffix}`,
            ...(status === "failed" ? { error: `${name} could not complete` } : {}),
            startedAt: new Date(Date.now() - 100),
            completedAt: new Date(),
          },
        }),
      );
      await runAsTenant(tenant, () =>
        createThreadMessage(db.prisma, {
          threadId: helperThread.id,
          role: "bot",
          botId: agentId,
          runId: helperRun.id,
          blocks: [{ kind: "text", text: answer }],
        }),
      );
      await runAsTenant(tenant, () =>
        returnHelperOutcome(
          { prisma: db.prisma, events: { notify: async () => undefined }, jobs: jobs.jobs },
          helperRun,
          { status, text: answer },
        ),
      );
      return helperRun;
    }

    const rodarRun = await delegate(
      rodarId,
      "RodarBot",
      "RODAR reduces and documents truck loading and unloading wait time.",
      "completed",
    );
    const constanceRun = await delegate(
      constanceId,
      "ConstanceBot",
      "Constance could not find relevant RODAR context.",
      "failed",
    );

    const waiting = await runAsTenant(tenant, () => gateway.get(started.reference, userId, "text"));
    expect(waiting.status).toBe("RUNNING");
    expect(waiting.responseText).toBeUndefined();

    const resultRuns = await runAsTenant(tenant, () =>
      system.run.findMany({
        where: {
          trigger: HELPER_RESULT_TRIGGER,
          delegatedFromRunId: { in: [rodarRun.id, constanceRun.id] },
        },
        orderBy: { createdAt: "asc" },
      }),
    );
    expect(resultRuns).toHaveLength(2);
    await expect(
      runAsTenant(tenant, () => workflowAgentRunForResult(db.prisma, spaceId, resultRuns[0]!.id)),
    ).resolves.toBe(root.id);
    for (const resultRun of resultRuns)
      await runAsTenant(tenant, async () => {
        await system.run.update({
          where: { id: resultRun.id },
          data: { status: "completed", startedAt: new Date(), completedAt: new Date() },
        });
        await createThreadMessage(db.prisma, {
          threadId: root.threadId,
          role: "bot",
          botId: chiefId,
          runId: resultRun.id,
          blocks: [
            {
              kind: "text",
              text: "RodarBot reports that RODAR reduces and records truck waiting time. ConstanceBot returned no relevant result.",
            },
          ],
        });
      });

    const recovered = await runAsTenant(tenant, () =>
      gateway.get(started.reference, userId, "text"),
    );
    expect(recovered).toMatchObject({
      status: "COMPLETED",
      responseText:
        "RodarBot reports that RODAR reduces and records truck waiting time. ConstanceBot returned no relevant result.",
      consolidatedRunId: resultRuns.at(-1)?.id,
      delegations: [
        {
          agentId: rodarId,
          agentName: "RodarBot",
          taskId: expect.any(String),
          responseText: "RODAR reduces and documents truck loading and unloading wait time.",
          status: "completed",
        },
        {
          agentId: constanceId,
          agentName: "ConstanceBot",
          status: "failed",
          error: {
            code: "AGENT_FAILED",
            message: "ConstanceBot could not complete",
            retryable: true,
          },
        },
      ],
    });
    const replay = await runAsTenant(tenant, () => gateway.get(started.reference, userId, "text"));
    expect(replay).toMatchObject({
      status: "COMPLETED",
      consolidatedRunId: resultRuns.at(-1)?.id,
    });
  });
});
