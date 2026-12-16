import type {
  Workflow,
  WorkflowDefinition,
  WorkflowLayout,
  WorkflowRun,
  WorkflowVersion,
} from "@rakazo/contracts";
import {
  WorkflowDefinitionSchema,
  WorkflowLayoutSchema,
  WorkflowRunSchema,
  WorkflowSchema,
  WorkflowVersionSchema,
} from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";

function workflowDto(row: {
  id: string;
  name: string;
  description: string;
  status: string;
  latestVersion: number;
  draftDefinition: unknown;
  draftLayout: unknown;
  createdAt: Date;
  updatedAt: Date;
}): Workflow {
  return WorkflowSchema.parse({
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    latestVersion: row.latestVersion,
    definition: WorkflowDefinitionSchema.parse(row.draftDefinition),
    layout: WorkflowLayoutSchema.parse(row.draftLayout),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function versionDto(row: {
  workflowId: string;
  version: number;
  definition: unknown;
  layout: unknown;
  publishedByUserId: string;
  createdAt: Date;
}): WorkflowVersion {
  return WorkflowVersionSchema.parse({
    workflowId: row.workflowId,
    version: row.version,
    definition: WorkflowDefinitionSchema.parse(row.definition),
    layout: WorkflowLayoutSchema.parse(row.layout),
    publishedByUserId: row.publishedByUserId,
    createdAt: row.createdAt.toISOString(),
  });
}

function runDto(row: {
  id: string;
  workflowId: string;
  workflowVersion: number;
  status: string;
  input: unknown;
  error: string | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  nodeRuns: { nodeId: string; nodeType: string; status: string }[];
}): WorkflowRun {
  return WorkflowRunSchema.parse({
    id: row.id,
    workflowId: row.workflowId,
    workflowVersion: row.workflowVersion,
    status: row.status,
    input: row.input,
    error: row.error,
    nodes: row.nodeRuns.map(({ nodeId, nodeType, status }) => ({ nodeId, nodeType, status })),
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
  });
}

const workflowSelect = {
  id: true,
  name: true,
  description: true,
  status: true,
  latestVersion: true,
  draftDefinition: true,
  draftLayout: true,
  createdAt: true,
  updatedAt: true,
} as const;

const runInclude = {
  nodeRuns: {
    select: { nodeId: true, nodeType: true, status: true },
    orderBy: { createdAt: "asc" as const },
  },
} as const;

export async function listWorkflows(prisma: PrismaClient, spaceId: string): Promise<Workflow[]> {
  const rows = await prisma.workflow.findMany({
    where: { spaceId },
    select: workflowSelect,
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
  });
  return rows.map(workflowDto);
}

export async function getWorkflow(prisma: PrismaClient, spaceId: string, id: string) {
  const row = await prisma.workflow.findFirst({
    where: { id, spaceId },
    select: {
      ...workflowSelect,
      versions: {
        select: {
          workflowId: true,
          version: true,
          definition: true,
          layout: true,
          publishedByUserId: true,
          createdAt: true,
        },
        orderBy: { version: "desc" },
      },
    },
  });
  return row ? { workflow: workflowDto(row), versions: row.versions.map(versionDto) } : null;
}

export async function createWorkflow(
  prisma: PrismaClient,
  input: { spaceId: string; userId: string; name: string },
): Promise<Workflow> {
  const row = await prisma.workflow.create({
    data: {
      spaceId: input.spaceId,
      createdByUserId: input.userId,
      updatedByUserId: input.userId,
      name: input.name,
    },
    select: workflowSelect,
  });
  return workflowDto(row);
}

export async function updateWorkflowDraft(
  prisma: PrismaClient,
  input: {
    spaceId: string;
    userId: string;
    id: string;
    expectedUpdatedAt: Date;
    name?: string;
    description?: string;
    definition?: WorkflowDefinition;
    layout?: WorkflowLayout;
  },
): Promise<Workflow | null | "conflict"> {
  const data = {
    updatedByUserId: input.userId,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.definition !== undefined
      ? { draftDefinition: input.definition as Prisma.InputJsonValue, status: "DRAFT" }
      : {}),
    ...(input.layout !== undefined
      ? { draftLayout: input.layout as Prisma.InputJsonValue, status: "DRAFT" }
      : {}),
  };
  const count = await prisma.workflow.updateMany({
    where: { id: input.id, spaceId: input.spaceId, updatedAt: input.expectedUpdatedAt },
    data,
  });
  if (count.count === 0) {
    return (await prisma.workflow.findFirst({ where: { id: input.id, spaceId: input.spaceId } }))
      ? "conflict"
      : null;
  }
  const row = await prisma.workflow.findFirst({
    where: { id: input.id, spaceId: input.spaceId },
    select: workflowSelect,
  });
  return row ? workflowDto(row) : null;
}

export async function publishWorkflow(
  prisma: PrismaClient,
  input: { spaceId: string; userId: string; id: string; expectedUpdatedAt: Date },
): Promise<{ workflow: Workflow; version: WorkflowVersion } | null | "conflict"> {
  return prisma.$transaction(async (tx) => {
    const row = await tx.workflow.findFirst({
      where: { id: input.id, spaceId: input.spaceId },
      select: { ...workflowSelect, updatedAt: true },
    });
    if (!row) return null;
    if (row.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) return "conflict";
    const version = row.latestVersion + 1;
    const updated = await tx.workflow.updateMany({
      where: { id: input.id, spaceId: input.spaceId, updatedAt: input.expectedUpdatedAt },
      data: { status: "PUBLISHED", latestVersion: version, updatedByUserId: input.userId },
    });
    if (updated.count === 0) return "conflict";
    const snapshot = await tx.workflowVersion.create({
      data: {
        spaceId: input.spaceId,
        workflowId: input.id,
        version,
        publishedByUserId: input.userId,
        definition: row.draftDefinition as Prisma.InputJsonValue,
        layout: row.draftLayout as Prisma.InputJsonValue,
      },
    });
    const published = await tx.workflow.findFirst({
      where: { id: input.id, spaceId: input.spaceId },
      select: workflowSelect,
    });
    return published ? { workflow: workflowDto(published), version: versionDto(snapshot) } : null;
  });
}

export async function removeWorkflow(prisma: PrismaClient, spaceId: string, id: string) {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM workflows WHERE id = ${id} AND "spaceId" = ${spaceId} FOR UPDATE
    `;
    if (!rows[0]) return "missing" as const;
    const run = await tx.workflowRun.findFirst({
      where: { workflowId: id, spaceId },
      select: { id: true },
    });
    if (run) return "has-runs" as const;
    await tx.workflow.delete({ where: { id } });
    return "removed" as const;
  });
}

export async function createWorkflowRun(
  prisma: PrismaClient,
  input: {
    spaceId: string;
    userId: string;
    workflowId: string;
    clientNonce: string;
    input: Record<string, unknown>;
  },
): Promise<WorkflowRun | null> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM workflows WHERE id = ${input.workflowId} AND "spaceId" = ${input.spaceId} FOR UPDATE
    `;
    if (!locked[0]) return null;
    const existing = await tx.workflowRun.findFirst({
      where: {
        spaceId: input.spaceId,
        workflowId: input.workflowId,
        clientNonce: input.clientNonce,
      },
      include: runInclude,
    });
    if (existing) return runDto(existing);
    const workflow = await tx.workflow.findFirst({
      where: { id: input.workflowId, spaceId: input.spaceId, status: "PUBLISHED" },
      select: { id: true, latestVersion: true },
    });
    if (!workflow) return null;
    const version = await tx.workflowVersion.findFirst({
      where: { workflowId: workflow.id, spaceId: input.spaceId, version: workflow.latestVersion },
      select: { definition: true },
    });
    if (!version) return null;
    const definition = WorkflowDefinitionSchema.parse(version.definition);
    const created = await tx.workflowRun.create({
      data: {
        spaceId: input.spaceId,
        workflowId: workflow.id,
        workflowVersion: workflow.latestVersion,
        triggeredByUserId: input.userId,
        clientNonce: input.clientNonce,
        input: input.input as Prisma.InputJsonValue,
        nodeRuns: {
          create: definition.nodes.map(({ id, type }) => ({
            nodeId: id,
            nodeType: type,
            status: "PENDING",
          })),
        },
      },
      include: runInclude,
    });
    return runDto(created);
  });
}

export async function getWorkflowRun(prisma: PrismaClient, spaceId: string, id: string) {
  const row = await prisma.workflowRun.findFirst({ where: { id, spaceId }, include: runInclude });
  return row ? runDto(row) : null;
}

export async function listWorkflowRuns(
  prisma: PrismaClient,
  spaceId: string,
  workflowId: string,
  limit: number,
) {
  const rows = await prisma.workflowRun.findMany({
    where: { workflowId, spaceId },
    include: runInclude,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit,
  });
  return rows.map(runDto);
}

export async function cancelQueuedWorkflowRun(prisma: PrismaClient, spaceId: string, id: string) {
  return prisma.$transaction(async (tx) => {
    const run = await tx.workflowRun.findFirst({
      where: { id, spaceId },
      select: { status: true },
    });
    if (!run) return "missing" as const;
    if (run.status !== "QUEUED") return "not-queued" as const;
    await tx.workflowRun.updateMany({
      where: { id, spaceId, status: "QUEUED" },
      data: { status: "CANCELLED", completedAt: new Date() },
    });
    await tx.workflowNodeRun.updateMany({
      where: { workflowRunId: id, spaceId, status: "PENDING" },
      data: { status: "CANCELLED" },
    });
    return "cancelled" as const;
  });
}
