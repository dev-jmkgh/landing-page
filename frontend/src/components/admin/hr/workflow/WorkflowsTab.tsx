'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useDialogs } from '@/components/admin/ConfirmDialog';
import { CellActions, CellStack, DataTable } from '@/components/admin/DataTable';
import { LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { formatDate } from '@/lib/telecalling';
import {
  describeApprovers,
  describeCondition,
  workflowAdminApi,
  type NameLookup,
  type StageDef,
  type WorkflowDefinition,
  type WorkflowOptions,
} from '@/lib/hrWorkflow';
import { Tag, TableSkeleton } from '../../telecalling/shared';
import { writeFailure } from '../leave/shared';
import { useHrCan } from '../onbehalf/shared';
import { isAbort } from '../people/shared';
import { WorkflowEditor } from './WorkflowEditor';
import { peopleNamedIn, useWorkflowRefs } from './shared';

/**
 * Every approval workflow, grouped by what is being approved: the custom ones in the order
 * they are tried (highest priority first), then the default that catches the rest. Each is
 * shown in words — when it applies, and who approves at each stage — so the list reads as
 * the company's approval rules without opening anything.
 *
 * The list is small and comes whole from the server. Changing it needs
 * `hrm.workflows.manage`; without it the list is read-only.
 */

type Editing = { type: WorkflowOptions['types'][number]; existing: WorkflowDefinition | null };

export function WorkflowsTab({ onUnauthorized }: { onUnauthorized: () => void }) {
  const dialogs = useDialogs();
  const can = useHrCan();
  const canManage = can('hrm.workflows.manage');
  const { refs, error: refsError, rememberName, rememberPeople, lookup } = useWorkflowRefs(onUnauthorized);

  const [items, setItems] = useState<WorkflowDefinition[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const abort = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    setError(null);
    try {
      const definitions = await workflowAdminApi.list(undefined, controller.signal);
      // The people they name come with names (and whether they can still act): keep them for the editor's chips.
      rememberPeople(peopleNamedIn(definitions));
      setItems(definitions);
    } catch (caught) {
      if (isAbort(caught)) return;
      if (caught instanceof ApiError && caught.status === 401) {
        onUnauthorized();
        return;
      }
      setError(caught instanceof ApiError ? caught.message : 'Could not load the approval workflows.');
    } finally {
      if (abort.current === controller) setLoading(false);
    }
  }, [onUnauthorized, rememberPeople]);

  useEffect(() => {
    void load();
    return () => abort.current?.abort();
  }, [load]);

  const remove = async (workflow: WorkflowDefinition) => {
    const confirmed = await dialogs.confirm({
      title: `Delete “${workflow.name}”?`,
      message:
        'Requests already waiting keep the steps they started with. New requests follow the next workflow that matches them, or the default.',
      confirmLabel: 'Delete workflow',
      danger: true,
    });
    if (!confirmed) return;
    setBusyId(workflow.id);
    setError(null);
    setNotice(null);
    try {
      await workflowAdminApi.remove(workflow.id);
      setNotice(`“${workflow.name}” is deleted.`);
      await load();
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        'Only someone who may edit approval workflows can delete one.',
        'The workflow could not be deleted.',
      );
      if (message !== null) setError(message);
    } finally {
      setBusyId(null);
    }
  };

  const types = refs?.options.types ?? [];

  return (
    <>
      <div className="hrw-intro">
        <p>
          When a request is raised, the workflows for its kind are tried from the highest priority down, and the first
          whose conditions all match decides who approves it, stage by stage. The default applies when no other
          matches. Editing a workflow makes a new version; requests already waiting keep the version they started with.
        </p>
        <p className="tc-muted">
          Someone allowed to decide outside a workflow can still approve or reject any request at any stage; that ends
          the steps still open and is recorded as such.
        </p>
        <p className="tc-muted">
          HR’s own request types that need approval are listed here too, after the built-in kinds. Their forms and
          whether they need approval are set on the Request types tab.
        </p>
      </div>

      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      {refsError ? <FormAlert variant="error">{refsError}</FormAlert> : null}
      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}

      {items === null || refs === null ? (
        loading || (!refsError && refs === null) ? (
          <TableSkeleton rows={5} />
        ) : null
      ) : (
        <LoadingOverlay busy={loading}>
          {types.map((type) => {
            const ofType = items.filter((item) => item.workflowType === type.code);
            // Custom ones by priority as the server tried them; the default last.
            const ordered = [
              ...ofType.filter((item) => !item.isDefault).sort((a, b) => b.priority - a.priority || a.id - b.id),
              ...ofType.filter((item) => item.isDefault),
            ];
            const headingId = `hrw-type-${type.code.replace(/[^a-z0-9_-]/gi, '-')}`;
            const isRequestType = type.requestTypeId !== null;
            return (
              <section key={type.code} className="hrw-type" aria-labelledby={headingId}>
                <div className="admin-toolbar hrp-section-head">
                  <h3 className="tc-section-title" id={headingId} style={{ margin: 0 }}>
                    {type.label}
                    <span className="hrw-type__count">
                      {ordered.length} {ordered.length === 1 ? 'workflow' : 'workflows'}
                    </span>
                    {isRequestType ? (
                      <span className="hrw-type__tags">
                        <Tag tone="progress">Request type</Tag>
                        {type.isActive ? null : <Tag tone="bad">Off</Tag>}
                      </span>
                    ) : null}
                  </h3>
                  {canManage ? (
                    <button
                      type="button"
                      className="btn btn--outline btn--sm"
                      onClick={() => {
                        setNotice(null);
                        setEditing({ type, existing: null });
                      }}
                    >
                      <Icon name="add" size={15} />
                      New {type.label.toLowerCase()} workflow
                    </button>
                  ) : null}
                </div>

                <DataTable
                  rows={ordered}
                  rowKey={(row) => row.id}
                  rowBusy={(row) => busyId === row.id}
                  minWidth="64rem"
                  caption={`${type.label} workflows, in the order they are tried`}
                  columns={[
                    {
                      key: 'priority',
                      header: 'Priority',
                      width: '6.5rem',
                      align: 'end',
                      nowrap: true,
                      render: (row) => (row.isDefault ? <span className="tc-muted">Last</span> : row.priority),
                    },
                    {
                      key: 'workflow',
                      header: 'Workflow',
                      width: '15rem',
                      render: (row) => (
                        <CellStack primary={row.name} secondary={row.description ?? undefined}>
                          {row.isDefault ? <Tag tone="progress">Default</Tag> : null}
                          {row.isActive ? null : <Tag tone="bad">Off</Tag>}
                          <span className="tc-muted">
                            Version {row.version}
                            {row.updatedAt ? ` · ${formatDate(row.updatedAt)}` : ''}
                            {row.updatedByName ? ` · ${row.updatedByName}` : ''}
                          </span>
                        </CellStack>
                      ),
                    },
                    {
                      key: 'when',
                      header: 'Applies when',
                      width: '15rem',
                      render: (row) =>
                        row.isDefault ? (
                          <span className="tc-muted">Applies when no other matches</span>
                        ) : row.conditions.length === 0 ? (
                          <span>Every request</span>
                        ) : (
                          <ul className="hrw-words">
                            {row.conditions.map((condition, index) => (
                              <li key={index}>{describeCondition(condition, lookup, type.formFields)}</li>
                            ))}
                          </ul>
                        ),
                    },
                    {
                      key: 'stages',
                      header: 'Stages',
                      render: (row) => <StageWords stages={row.stages} names={lookup} />,
                    },
                    {
                      key: 'actions',
                      header: <span className="sr-only">Actions</span>,
                      align: 'end',
                      width: '9.5rem',
                      render: (row) =>
                        canManage ? (
                          <CellActions>
                            <button
                              type="button"
                              className="btn btn--outline btn--sm"
                              disabled={busyId === row.id}
                              onClick={() => {
                                setNotice(null);
                                setEditing({ type, existing: row });
                              }}
                              aria-label={`Edit ${row.name}`}
                            >
                              Edit
                            </button>
                            {row.isDefault ? null : (
                              <button
                                type="button"
                                className="btn btn--ghost btn--sm"
                                disabled={busyId === row.id}
                                onClick={() => void remove(row)}
                                aria-label={`Delete ${row.name}`}
                              >
                                Delete
                              </button>
                            )}
                          </CellActions>
                        ) : null,
                    },
                  ]}
                />
              </section>
            );
          })}
        </LoadingOverlay>
      )}

      {editing && refs ? (
        <WorkflowEditor
          key={`${editing.type.code}-${editing.existing?.id ?? 'new'}`}
          type={editing.type}
          existing={editing.existing}
          refs={refs}
          names={lookup}
          onPersonNamed={rememberName}
          onClose={() => setEditing(null)}
          onSaved={(_saved, message) => {
            setEditing(null);
            setNotice(message);
            void load();
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </>
  );
}

/** A workflow's stages, in order and in words. */
export function StageWords({ stages, names }: { stages: StageDef[]; names: NameLookup }) {
  return (
    <ol className="hrw-stage-words">
      {stages.map((stage, index) => (
        <li key={index}>
          <span className="hrw-stage-words__name">{stage.name}</span>
          <span>
            {describeApprovers(stage.approvers, names, stage.decision === 'all' ? ' and ' : ' or ')}
            {stage.decision === 'all' && countPeople(stage) > 1 ? ' — everyone must approve' : ''}.
          </span>
          {stage.escalateAfterHours !== null && stage.escalateTo.length > 0 ? (
            <span className="tc-muted">
              After {stage.escalateAfterHours} {stage.escalateAfterHours === 1 ? 'hour' : 'hours'}, also ask{' '}
              {describeApprovers(stage.escalateTo, names)}.
            </span>
          ) : null}
          {stage.fallback.length > 0 ? (
            <span className="tc-muted">If nobody above can take it: {describeApprovers(stage.fallback, names)}.</span>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

/** Roughly how many approvers a stage names: enough to say "everyone must approve" only when it means something. */
function countPeople(stage: StageDef): number {
  return stage.approvers.reduce((total, spec) => total + (spec.kind === 'specific' ? spec.accountIds.length : spec.kind === 'group' ? 2 : 1), 0);
}
