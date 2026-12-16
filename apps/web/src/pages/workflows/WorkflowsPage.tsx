import { Trans, useLingui } from "@lingui/react/macro";
import type { Workflow } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldGroup,
  FieldLabel,
  FormActions,
  Input,
  SectionHeading,
  Spinner,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Plus, Workflow as WorkflowIcon } from "lucide-react";
import type { FormEvent } from "react";
import { useId, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Notice } from "../../components/Notice";
import {
  SettingsCard,
  SettingsGroup,
  SettingsListRow,
} from "../../components/settings/SettingsRows";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";

export function WorkflowsPage() {
  const { workflowId } = useParams<{ workflowId?: string }>();
  return workflowId ? <WorkflowDetail workflowId={workflowId} /> : <WorkflowList />;
}

function WorkflowList() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const queries = useSpaceQueries();
  const listOptions = queries.workflows.list.queryOptions();
  const listing = useQuery({ ...listOptions, refetchOnMount: "always" });
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const nameId = useId();

  const create = useSave({
    save: (input: { name: string }, rpc) => rpc.workflows.create(input),
    stale: [listOptions.queryKey],
    failed: t`Could not create workflow.`,
    onSaved: (workflow) => {
      toast.success(t`Created`);
      setName("");
      setCreateOpen(false);
      navigate(`/app/workflows/${encodeURIComponent(workflow.id)}`);
    },
  });

  const workflows = listing.data ?? [];
  const loadError = listing.error ? errorText(listing.error, t`Could not load workflows.`) : null;

  function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedName = name.trim();
    if (trimmedName && !create.pending) create.run({ name: trimmedName });
  }

  return (
    <main className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex items-center gap-3 px-6 py-5">
        <SectionHeading variant="heading" className="me-auto">
          <Trans>Workflows</Trans>
        </SectionHeading>
        {workflows.length > 0 ? (
          <Button variant="secondary" onClick={() => setCreateOpen(true)}>
            <Plus data-icon="inline-start" />
            <Trans>New workflow</Trans>
          </Button>
        ) : null}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
        {loadError && !listing.data ? (
          <div className="space-y-3">
            <Notice tone="error">{loadError}</Notice>
            <Button variant="secondary" onClick={() => void listing.refetch()}>
              <Trans>Try again</Trans>
            </Button>
          </div>
        ) : listing.isPending ? (
          <div
            className="flex items-center gap-2 py-8 text-body text-muted-foreground"
            role="status"
          >
            <Spinner aria-label={t`Loading workflows`} />
            <Trans>Loading workflows</Trans>
          </div>
        ) : workflows.length === 0 ? (
          <div className="space-y-3">
            {loadError ? <Notice tone="error">{loadError}</Notice> : null}
            <Empty className="min-h-64">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <WorkflowIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <Trans>No workflows yet</Trans>
                </EmptyTitle>
              </EmptyHeader>
              <Button onClick={() => setCreateOpen(true)}>
                <Plus data-icon="inline-start" />
                <Trans>Create workflow</Trans>
              </Button>
            </Empty>
          </div>
        ) : (
          <div className="max-w-3xl space-y-3">
            {loadError ? <Notice tone="error">{loadError}</Notice> : null}
            <SettingsGroup as="ul" data-testid="workflows-list">
              {workflows.map((workflow) => (
                <li key={workflow.id}>
                  <SettingsListRow
                    label={workflow.name}
                    onClick={() => navigate(`/app/workflows/${encodeURIComponent(workflow.id)}`)}
                  >
                    <span className="shrink-0 text-body-sm text-muted-foreground">
                      {workflow.status === "PUBLISHED" ? (
                        <Trans>Published</Trans>
                      ) : (
                        <Trans>Draft</Trans>
                      )}
                    </span>
                  </SettingsListRow>
                  <div className="px-3 pb-3 text-body-sm text-muted-foreground">
                    <Trans>Updated {formatRelativeTime(workflow.updatedAt)}</Trans>
                  </div>
                </li>
              ))}
            </SettingsGroup>
          </div>
        )}
      </div>

      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          if (!create.pending) setCreateOpen(open);
        }}
      >
        <DialogContent data-testid="workflow-create-dialog">
          <DialogHeader>
            <DialogTitle>
              <Trans>New workflow</Trans>
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={submitCreate}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor={nameId}>
                  <Trans>Name</Trans>
                </FieldLabel>
                <Input
                  id={nameId}
                  value={name}
                  maxLength={120}
                  autoFocus
                  required
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              <DialogFooter>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={create.pending}
                  onClick={() => setCreateOpen(false)}
                >
                  <Trans>Cancel</Trans>
                </Button>
                <Button type="submit" disabled={create.pending || !name.trim()}>
                  <Trans>Create</Trans>
                </Button>
              </DialogFooter>
            </FieldGroup>
          </form>
        </DialogContent>
      </Dialog>
    </main>
  );
}

function WorkflowDetail({ workflowId }: { workflowId: string }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const queries = useSpaceQueries();
  const detailOptions = queries.workflows.get.queryOptions({ input: { workflowId } });
  const detail = useQuery({ ...detailOptions, refetchOnMount: "always" });
  const workflow = detail.data?.workflow;
  const [editing, setEditing] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const nameId = useId();
  const descriptionId = useId();

  const update = useSave({
    save: (input: { workflow: Workflow; name: string; description: string }, rpc) =>
      rpc.workflows.update({
        workflowId: input.workflow.id,
        expectedUpdatedAt: input.workflow.updatedAt,
        name: input.name,
        description: input.description,
      }),
    stale: [detailOptions.queryKey, queries.workflows.list.queryKey()],
    failed: t`Could not save workflow.`,
    onSaved: () => {
      toast.success(t`Saved`);
      setEditing(false);
    },
  });

  const remove = useSave({
    save: (id: string, rpc) => rpc.workflows.remove({ workflowId: id }),
    stale: [queries.workflows.list.queryKey()],
    failed: t`Could not delete workflow.`,
    onSaved: () => {
      setDeleteOpen(false);
      toast.success(t`Deleted`);
      navigate("/app/workflows", { replace: true });
    },
  });

  function beginEditing() {
    if (!workflow) return;
    setName(workflow.name);
    setDescription(workflow.description);
    setEditing(true);
    update.reset();
  }

  function submitUpdate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!workflow || update.pending) return;
    const trimmedName = name.trim();
    if (!trimmedName) return;
    update.run({ workflow, name: trimmedName, description: description.trim() });
  }

  if (detail.isPending) {
    return (
      <div
        className="flex h-full items-center gap-2 px-6 text-body text-muted-foreground"
        role="status"
      >
        <Spinner aria-label={t`Loading workflow`} />
        <Trans>Loading workflow</Trans>
      </div>
    );
  }

  if (!workflow) {
    return (
      <main className="space-y-4 p-6">
        <Button variant="ghost" onClick={() => navigate("/app/workflows")}>
          <ArrowLeft data-icon="inline-start" />
          <Trans>Workflows</Trans>
        </Button>
        <Notice tone="error">{errorText(detail.error, t`Could not load workflow.`)}</Notice>
      </main>
    );
  }

  return (
    <main className="h-full overflow-y-auto bg-background px-6 py-5">
      <div className="max-w-3xl space-y-6">
        <header className="flex items-start gap-3">
          <Button
            variant="ghost"
            size="icon"
            aria-label={t`Back to workflows`}
            className="-ms-2 mt-0.5 shrink-0 text-muted-foreground"
            onClick={() => navigate("/app/workflows")}
          >
            <ArrowLeft className="rtl:rotate-180" />
          </Button>
          <div className="min-w-0 flex-1">
            <SectionHeading variant="heading" className="break-words">
              {workflow.name}
            </SectionHeading>
            <p className="mt-1 text-body-sm text-muted-foreground">
              {workflow.status === "PUBLISHED" ? (
                <Trans>Published version {workflow.latestVersion}</Trans>
              ) : (
                <Trans>Draft</Trans>
              )}
            </p>
          </div>
          {!editing ? (
            <Button variant="secondary" onClick={beginEditing}>
              <Trans>Edit</Trans>
            </Button>
          ) : null}
        </header>

        {detail.isRefetchError ? (
          <Notice tone="error">{errorText(detail.error, t`Could not refresh workflow.`)}</Notice>
        ) : null}

        {editing ? (
          <form onSubmit={submitUpdate}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor={nameId}>
                  <Trans>Name</Trans>
                </FieldLabel>
                <Input
                  id={nameId}
                  value={name}
                  maxLength={120}
                  required
                  disabled={update.pending}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={descriptionId}>
                  <Trans>Description</Trans>
                </FieldLabel>
                <Input
                  id={descriptionId}
                  value={description}
                  maxLength={2000}
                  disabled={update.pending}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </Field>
              <FormActions
                destructive={
                  <Button
                    type="button"
                    variant="destructive-secondary"
                    disabled={remove.pending || update.pending}
                    onClick={() => setDeleteOpen(true)}
                  >
                    <Trans>Delete workflow</Trans>
                  </Button>
                }
              >
                <Button type="button" variant="ghost" onClick={() => setEditing(false)}>
                  <Trans>Cancel</Trans>
                </Button>
                <Button type="submit" disabled={update.pending || !name.trim()}>
                  <Trans>Save</Trans>
                </Button>
              </FormActions>
            </FieldGroup>
          </form>
        ) : (
          <>
            <SettingsCard>
              <SectionHeading variant="label" className="mb-2">
                <Trans>Description</Trans>
              </SectionHeading>
              <p className="whitespace-pre-wrap break-words text-body">
                {workflow.description || (
                  <span className="text-muted-foreground">
                    <Trans>No description</Trans>
                  </span>
                )}
              </p>
              <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-body-sm text-muted-foreground">
                <span>
                  <Trans>{workflow.definition.nodes.length} nodes</Trans>
                </span>
                <span>
                  <Trans>Updated {formatRelativeTime(workflow.updatedAt)}</Trans>
                </span>
              </div>
            </SettingsCard>
            <FormActions
              destructive={
                <Button
                  variant="destructive-secondary"
                  disabled={remove.pending || update.pending}
                  onClick={() => setDeleteOpen(true)}
                >
                  <Trans>Delete workflow</Trans>
                </Button>
              }
            />
          </>
        )}
      </div>

      <ConfirmDialog
        open={deleteOpen}
        onCancel={() => setDeleteOpen(false)}
        title={t`Delete ${workflow.name}?`}
        description={t`This workflow and its saved definition will be removed.`}
        confirmLabel={t`Delete`}
        busy={remove.pending}
        onConfirm={() => remove.run(workflow.id)}
      />
    </main>
  );
}
