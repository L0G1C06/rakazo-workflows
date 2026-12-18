-- Additive human interaction records for workflow runs.
ALTER TABLE "workflow_runs"
  ADD COLUMN "humanWaitStartedAt" TIMESTAMP(3),
  ADD COLUMN "pausedDurationMs" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "workflow_human_interactions" (
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "workflowRunId" TEXT NOT NULL,
  "nodeId" TEXT NOT NULL,
  "iteration" INTEGER NOT NULL DEFAULT 1,
  "type" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "instructions" TEXT NOT NULL DEFAULT '',
  "criteria" TEXT NOT NULL DEFAULT '',
  "context" JSONB NOT NULL DEFAULT '{}',
  "fields" JSONB NOT NULL DEFAULT '[]',
  "requiredApprovals" INTEGER NOT NULL DEFAULT 1,
  "approverPolicy" TEXT NOT NULL DEFAULT 'space_members',
  "responses" JSONB NOT NULL DEFAULT '[]',
  "history" JSONB NOT NULL DEFAULT '[]',
  "requestedByUserId" TEXT NOT NULL,
  "reviewAgentNodeId" TEXT,
  "reviewAgentAttempt" INTEGER,
  "expiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  CONSTRAINT "workflow_human_interactions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "workflow_human_interactions_id_spaceId_key" UNIQUE ("id", "spaceId"),
  CONSTRAINT "workflow_human_interactions_run_node_iteration_key" UNIQUE ("workflowRunId", "nodeId", "iteration"),
  CONSTRAINT "workflow_human_interactions_run_space_fkey"
    FOREIGN KEY ("workflowRunId", "spaceId") REFERENCES "workflow_runs"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "workflow_human_interactions_space_run_status_idx"
  ON "workflow_human_interactions"("spaceId", "workflowRunId", "status");
CREATE INDEX "workflow_human_interactions_status_expires_idx"
  ON "workflow_human_interactions"("status", "expiresAt");

ALTER TABLE "workflow_human_interactions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "workflow_human_interactions_system" ON "workflow_human_interactions"
  USING (current_setting('app.rls_bypass', true) = 'on');
CREATE POLICY "workflow_human_interactions_tenant" ON "workflow_human_interactions"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
