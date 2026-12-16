import * as z from "zod";
import { Id, IsoDate } from "../ids.js";

const WORKFLOW_DEFINITION_SCHEMA_VERSION = 1;
const WORKFLOW_NODE_LIMIT = 200;
const WORKFLOW_EDGE_LIMIT = 500;

const WorkflowNodeSchema = z.object({
  id: Id,
  type: z
    .string()
    .regex(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_-]*)+$/)
    .max(100),
  config: z.record(z.string(), z.json()),
});

const WorkflowEdgeSchema = z.object({
  id: Id,
  source: Id,
  target: Id,
  sourcePort: z.string().min(1).max(100).optional(),
  targetPort: z.string().min(1).max(100).optional(),
});
export type WorkflowEdge = z.infer<typeof WorkflowEdgeSchema>;

export const WorkflowDefinitionSchema = z.object({
  schemaVersion: z.literal(WORKFLOW_DEFINITION_SCHEMA_VERSION),
  nodes: z.array(WorkflowNodeSchema).max(WORKFLOW_NODE_LIMIT),
  edges: z.array(WorkflowEdgeSchema).max(WORKFLOW_EDGE_LIMIT),
});
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

export const WorkflowLayoutSchema = z.object({
  nodes: z.record(Id, z.object({ x: z.number().finite(), y: z.number().finite() })),
  viewport: z
    .object({ x: z.number().finite(), y: z.number().finite(), zoom: z.number().positive() })
    .optional(),
});
export type WorkflowLayout = z.infer<typeof WorkflowLayoutSchema>;

const WorkflowStatusSchema = z.enum(["DRAFT", "PUBLISHED"]);
const WorkflowRunStatusSchema = z.enum([
  "QUEUED",
  "RUNNING",
  "WAITING_APPROVAL",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);
const WorkflowNodeRunStatusSchema = z.enum([
  "PENDING",
  "READY",
  "RUNNING",
  "WAITING",
  "COMPLETED",
  "FAILED",
  "SKIPPED",
  "CANCELLED",
]);

export const WorkflowSchema = z.object({
  id: Id,
  name: z.string().min(1).max(120),
  description: z.string().max(2000),
  status: WorkflowStatusSchema,
  latestVersion: z.number().int().nonnegative(),
  definition: WorkflowDefinitionSchema,
  layout: WorkflowLayoutSchema,
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type Workflow = z.infer<typeof WorkflowSchema>;

export const WorkflowVersionSchema = z.object({
  workflowId: Id,
  version: z.number().int().positive(),
  definition: WorkflowDefinitionSchema,
  layout: WorkflowLayoutSchema,
  publishedByUserId: Id,
  createdAt: IsoDate,
});
export type WorkflowVersion = z.infer<typeof WorkflowVersionSchema>;

const WorkflowNodeRunSchema = z.object({
  nodeId: Id,
  nodeType: WorkflowNodeSchema.shape.type,
  status: WorkflowNodeRunStatusSchema,
});
export const WorkflowRunSchema = z.object({
  id: Id,
  workflowId: Id,
  workflowVersion: z.number().int().positive(),
  status: WorkflowRunStatusSchema,
  input: z.record(z.string(), z.json()),
  error: z.string().nullable(),
  nodes: z.array(WorkflowNodeRunSchema),
  createdAt: IsoDate,
  startedAt: IsoDate.nullable(),
  completedAt: IsoDate.nullable(),
});
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;
