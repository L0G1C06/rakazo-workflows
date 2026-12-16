import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsTenant } from "../database/row-security.js";
import {
  cancelQueuedWorkflowRun,
  createWorkflow,
  createWorkflowRun,
  getWorkflow,
  getWorkflowRun,
  publishWorkflow,
  updateWorkflowDraft,
} from "./workflows.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("workflow foundation (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `workflow-org-${suffix}`;
  const spaceId = `workflow-space-${suffix}`;
  const otherSpaceId = `workflow-other-space-${suffix}`;
  const userId = `workflow-user-${suffix}`;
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
    await system.space.create({ data: { id: otherSpaceId, organizationId, name: otherSpaceId } });
  });

  afterAll(async () => {
    if (!db) return;
    await system.organization.deleteMany({ where: { id: organizationId } });
    await system.user.deleteMany({ where: { id: userId } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("publishes immutable snapshots, creates idempotent queued runs, and enforces Space RLS", async () => {
    const tenant = { spaceId, userId };
    const workflow = await runAsTenant(tenant, () =>
      createWorkflow(db.prisma, { ...tenant, name: "Build" }),
    );
    const definition = {
      schemaVersion: 1 as const,
      nodes: [{ id: "manual", type: "trigger.manual" as const, config: {} }],
      edges: [],
    };
    const draft = await runAsTenant(tenant, () =>
      updateWorkflowDraft(db.prisma, {
        ...tenant,
        id: workflow.id,
        expectedUpdatedAt: new Date(workflow.updatedAt),
        definition,
        layout: { nodes: { manual: { x: 12, y: 24 } } },
      }),
    );
    expect(draft).not.toBeNull();
    if (!draft || draft === "conflict") throw new Error("draft update did not succeed");

    const published = await runAsTenant(tenant, () =>
      publishWorkflow(db.prisma, {
        ...tenant,
        id: workflow.id,
        expectedUpdatedAt: new Date(draft.updatedAt),
      }),
    );
    expect(published).not.toBeNull();
    if (!published || published === "conflict") throw new Error("workflow publish did not succeed");
    expect(published.version).toMatchObject({ version: 1, definition });

    const runInput = {
      ...tenant,
      workflowId: workflow.id,
      clientNonce: "manual-run-1",
      input: { request: "compile" },
    };
    const run = await runAsTenant(tenant, () => createWorkflowRun(db.prisma, runInput));
    const replay = await runAsTenant(tenant, () => createWorkflowRun(db.prisma, runInput));
    expect(run).toMatchObject({
      status: "QUEUED",
      workflowVersion: 1,
      input: { request: "compile" },
    });
    expect(replay?.id).toBe(run?.id);
    expect(run?.nodes).toEqual([
      { nodeId: "manual", nodeType: "trigger.manual", status: "PENDING" },
    ]);

    await expect(
      runAsTenant({ spaceId: otherSpaceId, userId }, () =>
        getWorkflow(db.prisma, otherSpaceId, workflow.id),
      ),
    ).resolves.toBeNull();
    await expect(
      runAsTenant(tenant, () => cancelQueuedWorkflowRun(db.prisma, spaceId, run!.id)),
    ).resolves.toBe("cancelled");
    await expect(
      runAsTenant(tenant, () => getWorkflowRun(db.prisma, spaceId, run!.id)),
    ).resolves.toMatchObject({ status: "CANCELLED", nodes: [{ status: "CANCELLED" }] });
  });
});
