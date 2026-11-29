'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useDialogs } from '@/components/admin/ConfirmDialog';
import { CellActions, CellStack, DataTable } from '@/components/admin/DataTable';
import { LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { pageCount, type HrPaginated } from '@/lib/hr';
import { workflowAdminApi, type ApprovalGroup } from '@/lib/hrWorkflow';
import { EmptyPanel, Pager, Tag, TableSkeleton } from '../../telecalling/shared';
import { readUrlParam, useUrlParam, writeFailure } from '../leave/shared';
import { useHrCan } from '../onbehalf/shared';
import { isAbort } from '../people/shared';
import { ApprovalGroupDialog } from './ApprovalGroupDialog';

/**
 * Approval groups, a page at a time: named lists of people a workflow stage can ask
 * together. A group a workflow still names cannot be deleted or switched off; the server
 * says which workflows, and so does this list.
 */

const PAGE_SIZE = 20;
/** Members named in a row before "and N more". */
const MEMBERS_SHOWN = 4;

export function ApprovalGroupsTab({ onUnauthorized }: { onUnauthorized: () => void }) {
  const dialogs = useDialogs();
  const can = useHrCan();
  const canManage = can('hrm.workflows.manage');

  const [page, setPage] = useState(() => {
    const value = Number(readUrlParam('groupPage'));
    return Number.isInteger(value) && value > 1 ? value : 1;
  });
  const [data, setData] = useState<HrPaginated<ApprovalGroup> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [editing, setEditing] = useState<{ existing: ApprovalGroup | null } | null>(null);
  const abort = useRef<AbortController | null>(null);

  useUrlParam('groupPage', page > 1 ? String(page) : null);

  const load = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    setError(null);
    try {
      const result = await workflowAdminApi.groups({ page, pageSize: PAGE_SIZE }, controller.signal);
      // A page past the end — its last group was just deleted — steps back.
      if (result.items.length === 0 && result.total > 0 && page > 1) {
        setPage(pageCount(result));
        return;
      }
      setData(result);
    } catch (caught) {
      if (isAbort(caught)) return;
      if (caught instanceof ApiError && caught.status === 401) {
        onUnauthorized();
        return;
      }
      setError(caught instanceof ApiError ? caught.message : 'Could not load the approval groups.');
    } finally {
      if (abort.current === controller) setLoading(false);
    }
  }, [page, onUnauthorized]);

  useEffect(() => {
    void load();
    return () => abort.current?.abort();
  }, [load]);

  const remove = async (group: ApprovalGroup) => {
    const confirmed = await dialogs.confirm({
      title: `Delete “${group.name}”?`,
      // The server is the judge of whether a workflow still names it, and says which (409).
      message: 'Workflows can no longer ask it. Requests already waiting keep the approvers they were given.',
      confirmLabel: 'Delete group',
      danger: true,
    });
    if (!confirmed) return;
    setBusyId(group.id);
    setError(null);
    setNotice(null);
    try {
      await workflowAdminApi.removeGroup(group.id);
      setNotice(`“${group.name}” is deleted.`);
      await load();
    } catch (caught) {
      // A 409 `group_in_use` names the workflows that still use it.
      const message = writeFailure(
        caught,
        onUnauthorized,
        'Only someone who may edit approval workflows can delete a group.',
        'The group could not be deleted.',
      );
      if (message !== null) setError(message);
      if (caught instanceof ApiError && caught.code === 'group_in_use') await load();
    } finally {
      setBusyId(null);
    }
  };

  const items = data?.items ?? [];

  return (
    <>
      <div className="admin-toolbar">
        <p className="hrl-toolbar-text">
          A group is a list of people a workflow stage can ask together. With “one approver is enough”, the first member
          to act decides; with “everyone must approve”, each member must.
        </p>
        <div className="admin-filters">
          <button type="button" className="btn btn--outline" onClick={() => void load()}>
            <Icon name="refresh" size={16} />
            Refresh
          </button>
          {canManage ? (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setNotice(null);
                setEditing({ existing: null });
              }}
            >
              <Icon name="add" size={16} />
              New group
            </button>
          ) : null}
        </div>
      </div>

      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}

      {data === null ? (
        loading ? (
          <TableSkeleton rows={4} />
        ) : null
      ) : items.length === 0 ? (
        <EmptyPanel
          title="No approval groups yet"
          message="Make a group when a stage should go to the same few people every time — a finance team, say."
          actionLabel={canManage ? 'New group' : undefined}
          onAction={canManage ? () => setEditing({ existing: null }) : undefined}
        />
      ) : (
        <LoadingOverlay busy={loading}>
          <DataTable
            rows={items}
            rowKey={(row) => row.id}
            rowBusy={(row) => busyId === row.id}
            minWidth="56rem"
            caption="Approval groups"
            columns={[
              {
                key: 'name',
                header: 'Group',
                width: '15rem',
                render: (row) => (
                  <CellStack primary={row.name} secondary={row.description ?? undefined}>
                    {row.isActive ? null : <Tag tone="bad">Off</Tag>}
                  </CellStack>
                ),
              },
              {
                key: 'members',
                header: 'Members',
                render: (row) =>
                  row.members.length === 0 ? (
                    <span className="tc-muted">Nobody</span>
                  ) : (
                    <span>
                      {row.members
                        .slice(0, MEMBERS_SHOWN)
                        .map((member) => member.name)
                        .join(', ')}
                      {row.members.length > MEMBERS_SHOWN ? (
                        <span className="tc-muted"> and {row.members.length - MEMBERS_SHOWN} more</span>
                      ) : null}
                    </span>
                  ),
              },
              {
                key: 'used',
                header: 'Used by',
                width: '14rem',
                render: (row) =>
                  row.usedBy.length === 0 ? (
                    <span className="tc-muted">No workflow</span>
                  ) : (
                    <ul className="hrw-words">
                      {row.usedBy.map((name) => (
                        <li key={name}>{name}</li>
                      ))}
                    </ul>
                  ),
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
                          setEditing({ existing: row });
                        }}
                        aria-label={`Edit ${row.name}`}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        disabled={busyId === row.id}
                        onClick={() => void remove(row)}
                        aria-label={`Delete ${row.name}`}
                      >
                        Delete
                      </button>
                    </CellActions>
                  ) : null,
              },
            ]}
          />
        </LoadingOverlay>
      )}

      {data && data.total > PAGE_SIZE ? (
        <Pager
          page={data.page}
          totalPages={pageCount(data)}
          total={data.total}
          noun="group"
          busy={loading}
          onChange={setPage}
        />
      ) : null}

      {editing ? (
        <ApprovalGroupDialog
          key={editing.existing?.id ?? 'new'}
          existing={editing.existing}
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
