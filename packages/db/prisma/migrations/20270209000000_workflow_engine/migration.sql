-- Additive workflow run detail and recovery state for the engine.
ALTER TABLE "workflow_runs"
  ADD COLUMN "triggerSource" TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN "output" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "durationMs" INTEGER,
  ADD COLUMN "cancellationRequestedAt" TIMESTAMP(3),
  ADD COLUMN "wakeAt" TIMESTAMP(3);

CREATE INDEX "workflow_runs_status_wakeAt_idx" ON "workflow_runs"("status", "wakeAt");

ALTER TABLE "workflow_node_runs"
  ADD COLUMN "input" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "output" JSONB,
  ADD COLUMN "error" TEXT,
  ADD COLUMN "history" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "activePorts" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "wakeAt" TIMESTAMP(3),
  ADD COLUMN "startedAt" TIMESTAMP(3),
  ADD COLUMN "completedAt" TIMESTAMP(3),
  ADD COLUMN "durationMs" INTEGER;

ALTER TABLE "workflow_node_runs"
  ADD CONSTRAINT "workflow_node_runs_id_spaceId_key" UNIQUE ("id", "spaceId");

CREATE TABLE "workflow_run_events" (
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "workflowRunId" TEXT NOT NULL,
  "sequence" INTEGER NOT NULL,
  "type" TEXT NOT NULL,
  "nodeId" TEXT,
  "data" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "workflow_run_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "workflow_run_events_workflowRunId_sequence_key" UNIQUE ("workflowRunId", "sequence"),
  CONSTRAINT "workflow_run_events_workflowRunId_spaceId_fkey"
    FOREIGN KEY ("workflowRunId", "spaceId")
    REFERENCES "workflow_runs"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "workflow_run_events_spaceId_workflowRunId_createdAt_idx"
  ON "workflow_run_events"("spaceId", "workflowRunId", "createdAt");

DO $$
DECLARE
  protected text;
BEGIN
  FOREACH protected IN ARRAY ARRAY['workflow_run_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', protected);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (current_setting(''app.rls_bypass'', true) = ''on'')',
      protected || '_system', protected);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING ("spaceId" = NULLIF(current_setting(''app.space_id'', true), ''''))',
      protected || '_tenant', protected);
  END LOOP;
END $$;
