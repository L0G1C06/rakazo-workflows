import { Trans, useLingui } from "@lingui/react/macro";
import { followStream } from "@rakazo/core";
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
  Input,
  SectionHeading,
  Spinner,
  toast,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Workflow as WorkflowIcon } from "lucide-react";
import type { FormEvent } from "react";
import { useEffect, useId, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Notice } from "../../components/Notice";
import { SettingsGroup, SettingsListRow } from "../../components/settings/SettingsRows";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorText } from "../../lib/query/user-error";

export function WorkflowsPage() {
  return <WorkflowList />;
}

function WorkflowList() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const listOptions = queries.workflows.list.queryOptions();
  const listing = useQuery({ ...listOptions, refetchOnMount: "always" });
  useEffect(
    () =>
      followStream(
        (signal) => queries.notifications.subscribe.call(undefined, { signal }),
        (frame) => {
          if (frame.type === "workflows") void spaceChanged("workflows", queryClient);
        },
      ),
    [queries, queryClient],
  );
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
                    {workflow.waitingRunCount ? (
                      <span className="shrink-0 rounded-full bg-warning/10 px-2 py-0.5 text-caption text-warning">
                        <Trans>{workflow.waitingRunCount} waiting for response</Trans>
                      </span>
                    ) : null}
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
