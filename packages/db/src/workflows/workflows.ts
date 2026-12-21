import type { JobPublisher } from "@rakazo/adapter-kit";
import type {
  Workflow,
  WorkflowDefinition,
  WorkflowLayout,
  WorkflowRun,
  WorkflowRunDetails,
  WorkflowVersion,
} from "@rakazo/contracts";
import {
  WorkflowDefinitionSchema,
  WorkflowHumanInteractionSchema,
  WorkflowLayoutSchema,
  WorkflowNodeExecutionSchema,
  WorkflowRunDetailsSchema,
  WorkflowRunSchema,
  WorkflowSchema,
  WorkflowVersionSchema,
} from "@rakazo/contracts";
import { readJsonColumn } from "../database/json-column.js";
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
  triggerSource: string;
  input: unknown;
  output: unknown;
  error: string | null;
  durationMs: number | null;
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
    triggerSource: row.triggerSource,
    input: row.input,
    output: row.output,
    error: row.error,
    durationMs: row.durationMs,
    nodes: row.nodeRuns.map(({ nodeId, nodeType, status }) => ({ nodeId, nodeType, status })),
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
  });
}

function runDetailsDto(row: {
  id: string;
  workflowId: string;
  workflowVersion: number;
  status: string;
  triggerSource: string;
  input: unknown;
  output: unknown;
  error: string | null;
  durationMs: number | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  nodeRuns: {
    id: string;
    nodeId: string;
    nodeType: string;
    status: string;
    input: unknown;
    output: unknown;
    error: string | null;
    startedAt: Date | null;
    completedAt: Date | null;
    durationMs: number | null;
    history: unknown;
  }[];
  events: {
    sequence: number;
    type: string;
    nodeId: string | null;
    data: unknown;
    createdAt: Date;
  }[];
  humanInteractions: {
    id: string;
    workflowRunId: string;
    nodeId: string;
    iteration: number;
    type: string;
    status: string;
    title: string;
    description: string;
    instructions: string;
    criteria: string;
    context: unknown;
    fields: unknown;
    requiredApprovals: number;
    approverPolicy: string;
    responses: unknown;
    expiresAt: Date | null;
    createdAt: Date;
    completedAt: Date | null;
  }[];
}): WorkflowRunDetails {
  return WorkflowRunDetailsSchema.parse({
    ...runDto(row),
    nodes: row.nodeRuns.map((node) => nodeExecutionDto(node)),
    events: row.events.map((event) => ({
      ...event,
      createdAt: event.createdAt.toISOString(),
    })),
    interactions: row.humanInteractions.map((interaction) =>
      WorkflowHumanInteractionSchema.parse({
        ...interaction,
        context: interaction.context,
        fields: interaction.fields,
        responses: interaction.responses,
        expiresAt: interaction.expiresAt?.toISOString() ?? null,
        createdAt: interaction.createdAt.toISOString(),
        completedAt: interaction.completedAt?.toISOString() ?? null,
      }),
    ),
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

const runDetailsInclude = {
  nodeRuns: {
    orderBy: { createdAt: "asc" as const },
  },
  events: { orderBy: { sequence: "asc" as const } },
  humanInteractions: { orderBy: { iteration: "asc" } },
} as const;

export async function listWorkflows(prisma: PrismaClient, spaceId: string): Promise<Workflow[]> {
  const [rows, waitingRuns] = await Promise.all([
    prisma.workflow.findMany({
      where: { spaceId },
      select: workflowSelect,
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    }),
    prisma.workflowRun.groupBy({
      by: ["workflowId"],
      where: { spaceId, status: "WAITING_HUMAN" },
      _count: { _all: true },
    }),
  ]);
  const waitingCounts = new Map(waitingRuns.map((row) => [row.workflowId, row._count._all]));
  return rows.map((row) =>
    WorkflowSchema.parse({ ...workflowDto(row), waitingRunCount: waitingCounts.get(row.id) ?? 0 }),
  );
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
    const activeRun = await tx.workflowRun.findFirst({
      where: {
        workflowId: id,
        spaceId,
        status: { notIn: ["COMPLETED", "FAILED", "CANCELLED"] },
      },
      select: { id: true },
    });
    if (activeRun) return "has-active-runs" as const;
    await tx.workflowRun.deleteMany({ where: { workflowId: id, spaceId } });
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
    triggerSource?: "manual" | "webhook" | "schedule" | "git_event" | "api";
    jobs?: Pick<JobPublisher, "enqueueIn">;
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
        triggerSource: input.triggerSource ?? "manual",
        clientNonce: input.clientNonce,
        input: input.input as Prisma.InputJsonValue,
        nodeRuns: {
          create: definition.nodes.map(({ id, type }) => ({
            nodeId: id,
            nodeType: type,
            status: "PENDING",
          })),
        },
        events: {
          create: {
            sequence: 1,
            type: "run.queued",
            data: { source: input.triggerSource ?? "manual" },
          },
        },
      },
      include: runInclude,
    });
    await input.jobs?.enqueueIn(tx, {
      name: "workflow.continue",
      payload: { runId: created.id },
      availableAt: new Date(Date.now() + 60_000),
      replaceKey: `workflow:${created.id}`,
      maxAttempts: 25,
    });
    return runDto(created);
  });
}

export async function getWorkflowRun(prisma: PrismaClient, spaceId: string, id: string) {
  const row = await prisma.workflowRun.findFirst({
    where: { id, spaceId },
    include: runDetailsInclude,
  });
  return row ? runDetailsDto(row) : null;
}

export async function getWorkflowNodeRun(
  prisma: PrismaClient,
  spaceId: string,
  runId: string,
  nodeId: string,
) {
  const row = await prisma.workflowNodeRun.findFirst({
    where: { workflowRunId: runId, spaceId, nodeId },
  });
  if (!row) return null;
  return WorkflowNodeExecutionSchema.parse(nodeExecutionDto(row));
}

function nodeExecutionDto(row: {
  id: string;
  nodeId: string;
  nodeType: string;
  status: string;
  input: unknown;
  output: unknown;
  error: string | null;
  history: unknown;
  startedAt: Date | null;
  completedAt: Date | null;
  durationMs: number | null;
}) {
  const attemptRecords = readJsonColumn(
    WorkflowNodeExecutionSchema.shape.attemptRecords,
    row.history,
    { table: "workflow_node_runs", column: "history", id: row.id },
    "reject",
  );
  return {
    nodeId: row.nodeId,
    nodeType: row.nodeType,
    status: row.status,
    input: row.input,
    output: row.output,
    error: row.error,
    attempts: attemptRecords.length,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    durationMs: row.durationMs,
    attemptRecords,
  };
}

export async function appendWorkflowRunEvent(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    runId: string;
    type: string;
    nodeId?: string;
    data?: Record<string, unknown>;
  },
) {
  await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM workflow_runs WHERE id = ${input.runId} AND "spaceId" = ${input.spaceId} FOR UPDATE
  `;
  const latest = await tx.workflowRunEvent.aggregate({
    where: { workflowRunId: input.runId, spaceId: input.spaceId },
    _max: { sequence: true },
  });
  return tx.workflowRunEvent.create({
    data: {
      spaceId: input.spaceId,
      workflowRunId: input.runId,
      sequence: (latest._max.sequence ?? 0) + 1,
      type: input.type,
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      data: (input.data ?? {}) as Prisma.InputJsonValue,
    },
  });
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

export async function requestWorkflowRunCancellation(
  prisma: PrismaClient,
  spaceId: string,
  id: string,
  jobs?: Pick<JobPublisher, "cancelIn" | "enqueueIn">,
) {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM workflow_runs WHERE id = ${id} AND "spaceId" = ${spaceId} FOR UPDATE
    `;
    if (!rows[0]) return "missing" as const;
    const run = await tx.workflowRun.findFirst({
      where: { id, spaceId },
      select: { status: true, cancellationRequestedAt: true },
    });
    if (!run) return "missing" as const;
    if (run.status === "QUEUED") {
      await tx.workflowRun.update({
        where: { id },
        data: { status: "CANCELLED", completedAt: new Date(), cancellationRequestedAt: new Date() },
      });
      await tx.workflowNodeRun.updateMany({
        where: { workflowRunId: id, spaceId, status: { in: ["PENDING", "READY"] } },
        data: { status: "CANCELLED", completedAt: new Date() },
      });
      await appendWorkflowRunEvent(tx, { spaceId, runId: id, type: "run.cancelled" });
      await jobs?.cancelIn(tx, `workflow:${id}`);
      return "cancelled" as const;
    }
    if (["RUNNING", "WAITING_APPROVAL", "WAITING_HUMAN"].includes(run.status)) {
      if (!run.cancellationRequestedAt) {
        await tx.workflowRun.update({
          where: { id },
          data: { cancellationRequestedAt: new Date() },
        });
        await appendWorkflowRunEvent(tx, {
          spaceId,
          runId: id,
          type: "run.cancellation_requested",
        });
        if (run.status === "WAITING_HUMAN" || run.status === "WAITING_APPROVAL")
          await jobs?.enqueueIn(tx, {
            name: "workflow.continue",
            payload: { runId: id },
            availableAt: new Date(),
            replaceKey: `workflow:${id}`,
            maxAttempts: 25,
          });
      }
      return "requested" as const;
    }
    return "not-running" as const;
  });
}
