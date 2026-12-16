ALTER TABLE "workflow_node_runs"
  ADD COLUMN "agentRunId" TEXT,
  ADD COLUMN "agentTaskId" TEXT;

CREATE UNIQUE INDEX "workflow_node_runs_agentRunId_key"
  ON "workflow_node_runs"("agentRunId");

CREATE INDEX "workflow_node_runs_spaceId_agentTaskId_idx"
  ON "workflow_node_runs"("spaceId", "agentTaskId");
