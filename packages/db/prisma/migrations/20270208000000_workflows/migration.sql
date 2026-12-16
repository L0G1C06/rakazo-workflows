-- Additive: the previous release does not read or write workflow tables.
CREATE TABLE "workflows" (
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "createdByUserId" TEXT NOT NULL,
  "updatedByUserId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "latestVersion" INTEGER NOT NULL DEFAULT 0,
  "draftDefinition" JSONB NOT NULL DEFAULT '{"schemaVersion":1,"nodes":[],"edges":[]}',
  "draftLayout" JSONB NOT NULL DEFAULT '{"nodes":{}}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "workflows_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "workflows_id_spaceId_key" UNIQUE ("id", "spaceId"),
  CONSTRAINT "workflows_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "workflows_spaceId_updatedAt_idx" ON "workflows"("spaceId", "updatedAt");

CREATE TABLE "workflow_versions" (
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "workflowId" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "publishedByUserId" TEXT NOT NULL,
  "definition" JSONB NOT NULL,
  "layout" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "workflow_versions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "workflow_versions_id_spaceId_key" UNIQUE ("id", "spaceId"),
  CONSTRAINT "workflow_versions_workflowId_spaceId_version_key" UNIQUE ("workflowId", "spaceId", "version"),
  CONSTRAINT "workflow_versions_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "workflow_versions_workflowId_spaceId_fkey" FOREIGN KEY ("workflowId", "spaceId") REFERENCES "workflows"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "workflow_versions_spaceId_createdAt_idx" ON "workflow_versions"("spaceId", "createdAt");

CREATE FUNCTION "workflow_versions_immutable"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'workflow versions are immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "workflow_versions_no_update"
  BEFORE UPDATE ON "workflow_versions"
  FOR EACH ROW EXECUTE FUNCTION "workflow_versions_immutable"();

CREATE TABLE "workflow_runs" (
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "workflowId" TEXT NOT NULL,
  "workflowVersion" INTEGER NOT NULL,
  "triggeredByUserId" TEXT NOT NULL,
  "clientNonce" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "input" JSONB NOT NULL DEFAULT '{}',
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "startedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  CONSTRAINT "workflow_runs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "workflow_runs_id_spaceId_key" UNIQUE ("id", "spaceId"),
  CONSTRAINT "workflow_runs_spaceId_workflowId_clientNonce_key" UNIQUE ("spaceId", "workflowId", "clientNonce"),
  CONSTRAINT "workflow_runs_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "workflow_runs_workflowId_spaceId_fkey" FOREIGN KEY ("workflowId", "spaceId") REFERENCES "workflows"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "workflow_runs_workflowId_spaceId_workflowVersion_fkey" FOREIGN KEY ("workflowId", "spaceId", "workflowVersion") REFERENCES "workflow_versions"("workflowId", "spaceId", "version") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "workflow_runs_spaceId_workflowId_createdAt_idx" ON "workflow_runs"("spaceId", "workflowId", "createdAt");
CREATE INDEX "workflow_runs_status_createdAt_idx" ON "workflow_runs"("status", "createdAt");

CREATE TABLE "workflow_node_runs" (
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "workflowRunId" TEXT NOT NULL,
  "nodeId" TEXT NOT NULL,
  "nodeType" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "workflow_node_runs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "workflow_node_runs_workflowRunId_nodeId_key" UNIQUE ("workflowRunId", "nodeId"),
  CONSTRAINT "workflow_node_runs_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "workflow_node_runs_workflowRunId_spaceId_fkey" FOREIGN KEY ("workflowRunId", "spaceId") REFERENCES "workflow_runs"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "workflow_node_runs_spaceId_workflowRunId_status_idx" ON "workflow_node_runs"("spaceId", "workflowRunId", "status");

DO $$
DECLARE
  protected text;
BEGIN
  FOREACH protected IN ARRAY ARRAY['workflows', 'workflow_versions', 'workflow_runs', 'workflow_node_runs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', protected);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (current_setting(''app.rls_bypass'', true) = ''on'')',
      protected || '_system', protected);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING ("spaceId" = NULLIF(current_setting(''app.space_id'', true), ''''))',
      protected || '_tenant', protected);
  END LOOP;
END $$;
