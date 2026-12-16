import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id, IsoDate } from "../ids.js";
import {
  WorkflowDefinitionSchema,
  WorkflowLayoutSchema,
  WorkflowRunSchema,
  WorkflowSchema,
  WorkflowVersionSchema,
} from "./workflow.js";

const workflowId = z.object({ workflowId: Id });

export const workflowsRpc = {
  workflows: {
    list: oc.output(z.array(WorkflowSchema)),
    get: oc
      .input(workflowId)
      .output(z.object({ workflow: WorkflowSchema, versions: z.array(WorkflowVersionSchema) })),
    create: oc.input(z.object({ name: z.string().trim().min(1).max(120) })).output(WorkflowSchema),
    update: oc
      .input(
        workflowId.extend({
          expectedUpdatedAt: IsoDate,
          name: z.string().trim().min(1).max(120).optional(),
          description: z.string().max(2000).optional(),
          definition: WorkflowDefinitionSchema.optional(),
          layout: WorkflowLayoutSchema.optional(),
        }),
      )
      .output(WorkflowSchema),
    validate: oc
      .input(workflowId)
      .output(z.object({ valid: z.boolean(), issues: z.array(z.string()) })),
    publish: oc
      .input(workflowId.extend({ expectedUpdatedAt: IsoDate }))
      .output(z.object({ workflow: WorkflowSchema, version: WorkflowVersionSchema })),
    remove: oc.input(workflowId).output(z.object({ ok: z.literal(true) })),
    startRun: oc
      .input(
        workflowId.extend({
          clientNonce: z.string().trim().min(1).max(200),
          input: z.record(z.string(), z.json()).default({}),
        }),
      )
      .output(WorkflowRunSchema),
    getRun: oc.input(z.object({ runId: Id })).output(WorkflowRunSchema),
    listRuns: oc
      .input(workflowId.extend({ limit: z.number().int().min(1).max(100).default(25) }))
      .output(z.array(WorkflowRunSchema)),
    cancelRun: oc.input(z.object({ runId: Id })).output(z.object({ ok: z.literal(true) })),
  },
};
