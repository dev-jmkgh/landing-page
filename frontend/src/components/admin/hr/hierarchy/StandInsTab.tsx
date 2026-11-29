'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/admin/ConfirmDialog';
import { CellActions, CellStack, DataTable } from '@/components/admin/DataTable';
import { LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { pageCount, type HrPaginated } from '@/lib/hr';
import { formatLeaveRange } from '@/lib/hrLeave';
import {
  DELEGATION_STATUS_LABELS,
  DELEGATION_STATUS_TONE,
  hierarchyAdminApi,
  type Delegation,
} from '@/lib/hrWorkflow';
import { formatDate } from '@/lib/telecalling';
import { EmptyPanel, Pager, Tag, TableSkeleton } from '../../telecalling/shared';
import { readUrlEnum, readUrlParam, useUrlParam } from '../leave/shared';
import { useHrCan } from '../onbehalf/shared';
import { isAbort } from '../people/shared';
import { StandInDialog } from './StandInDialog';

/**
 * Stand-in approvers, a page at a time: who acts on whose approvals, and when. "Current"
 * is what is running now or starts later; "All" adds the finished and ended ones.
 *
 * Naming and ending one needs `hrm.hierarchy.manage`. Approvers can also name their own
 * stand-in in the HR app or on their self-service page; those are listed here too.
 */

const PAGE_SIZE = 20;
const FILTERS = ['current', 'all'] as const;
type Filter = (typeof FILTERS)[number];

export function StandInsTab({ onUnauthorized }: { onUnauthorized: () => void }) {
  const can = useHrCan();
  const canManage = can('hrm.hierarchy.manage');

  const [filter, setFilter] = useState<Filter>(() => readUrlEnum('standIns', FILTERS, 'current'));
  const [page, setPage] = useState(() => {
    const value = Number(readUrlParam('standInPage'));
    return Number.isInteger(value) && value > 1 ? value : 1;
  });
  const [data, setData] = useState<HrPaginated<Delegation> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [ending, setEnding] = useState<Delegation | null>(null);
  const [endBusy, setEndBusy] = useState(false);
  const [endError, setEndError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  useUrlParam('standIns', filter === 'current' ? null : filter);
  useUrlParam('standInPage', page > 1 ? String(page) : null);

  const load = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    setError(null);
    try {
      const result = await hierarchyAdminApi.delegations({ status: filter, page, pageSize: PAGE_SIZE }, controller.signal);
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
      setError(caught instanceof ApiError ? caught.message : 'Could not load the stand-ins.');
    } finally {
      if (abort.current === controller) setLoading(false);
    }
  }, [filter, page, onUnauthorized]);

  useEffect(() => {
    void load();
    return () => abort.current?.abort();
  }, [load]);

  const end = async () => {
    if (!ending) return;
    setEndBusy(true);
    setEndError(null);
    try {
      const ended = await hierarchyAdminApi.revokeDelegation(ending.id);
      setEnding(null);
      setNotice(`${ended.delegateName} no longer stands in for ${ended.delegatorName}.`);
      await load();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        onUnauthorized();
        return;
      }
      setEndError(
        caught instanceof ApiError && caught.status === 403
          ? 'Only someone who may manage reporting lines can end a stand-in.'
          : caught instanceof ApiError
            ? caught.message
            : 'The stand-in could not be ended.',
      );
    } finally {
      setEndBusy(false);
    }
  };

  const items = data?.items ?? [];

  return (
    <>
      <div className="admin-toolbar">
        <div className="tc-segmented" role="group" aria-label="Which stand-ins">
          {FILTERS.map((value) => (
            <button
              key={value}
              type="button"
              className="tc-segmented__button"
              aria-pressed={filter === value}
              onClick={() => {
                if (value === filter) return;
                setFilter(value);
                setPage(1);
              }}
            >
              {value === 'current' ? 'Current and upcoming' : 'All'}
            </button>
          ))}
        </div>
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
                setCreating(true);
              }}
            >
              <Icon name="add" size={16} />
              Name a stand-in
            </button>
          ) : null}
        </div>
      </div>

      <p className="hrl-filter-hint">
        While a stand-in is active, they can approve or reject whatever waits for the approver, as well as the approver
        can.
      </p>

      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}

      {data === null ? (
        loading ? (
          <TableSkeleton rows={4} />
        ) : null
      ) : items.length === 0 ? (
        <EmptyPanel
          title={filter === 'current' ? 'No stand-ins now' : 'No stand-ins yet'}
          message="When an approver is away, name someone to act on their approvals for those days."
          actionLabel={canManage ? 'Name a stand-in' : undefined}
          onAction={canManage ? () => setCreating(true) : undefined}
        />
      ) : (
        <LoadingOverlay busy={loading}>
          <DataTable
            rows={items}
            rowKey={(row) => row.id}
            minWidth="60rem"
            caption="Stand-in approvers"
            columns={[
              {
                key: 'approver',
                header: 'Whose approvals',
                width: '12rem',
                render: (row) => row.delegatorName,
              },
              {
                key: 'standIn',
                header: 'Stand-in',
                width: '12rem',
                render: (row) => row.delegateName,
              },
              {
                key: 'dates',
                header: 'Dates',
                width: '12rem',
                render: (row) => formatLeaveRange(row.startsOn, row.endsOn),
              },
              {
                key: 'reason',
                header: 'Reason',
                render: (row) =>
                  row.reason ? (
                    <span className="tc-prewrap">{row.reason}</span>
                  ) : (
                    <span className="tc-muted">—</span>
                  ),
              },
              {
                key: 'status',
                header: 'Status',
                width: '11rem',
                render: (row) => (
                  <CellStack
                    primary={<Tag tone={DELEGATION_STATUS_TONE[row.status]}>{DELEGATION_STATUS_LABELS[row.status]}</Tag>}
                    secondary={
                      row.status === 'revoked'
                        ? `by ${row.revokedByName ?? 'HR'}${row.revokedAt ? `, ${formatDate(row.revokedAt)}` : ''}`
                        : row.createdByName
                          ? `named by ${row.createdByName}`
                          : undefined
                    }
                  />
                ),
              },
              {
                key: 'actions',
                header: <span className="sr-only">Actions</span>,
                align: 'end',
                width: '7rem',
                render: (row) =>
                  canManage && (row.status === 'active' || row.status === 'upcoming') ? (
                    <CellActions>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => {
                          setNotice(null);
                          setEndError(null);
                          setEnding(row);
                        }}
                        aria-label={`End ${row.delegateName} standing in for ${row.delegatorName}`}
                      >
                        {row.status === 'upcoming' ? 'Cancel' : 'End'}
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
          noun="stand-in"
          busy={loading}
          onChange={setPage}
        />
      ) : null}

      {ending ? (
        <ConfirmDialog
          title={
            ending.status === 'upcoming'
              ? `Cancel ${ending.delegateName} standing in for ${ending.delegatorName}?`
              : `End ${ending.delegateName} standing in for ${ending.delegatorName}?`
          }
          confirmLabel={ending.status === 'upcoming' ? 'Cancel the stand-in' : 'End now'}
          busyLabel="Ending…"
          cancelLabel="Keep it"
          danger
          busy={endBusy}
          error={endError}
          onConfirm={() => void end()}
          onCancel={() => setEnding(null)}
        >
          <p className="dialog__text">
            {ending.status === 'upcoming'
              ? `It was due to run ${formatLeaveRange(ending.startsOn, ending.endsOn)}.`
              : `From now on, ${ending.delegateName} can no longer act on ${ending.delegatorName}’s approvals.`}
          </p>
        </ConfirmDialog>
      ) : null}

      {creating ? (
        <StandInDialog
          onClose={() => setCreating(false)}
          onSaved={(_saved, message) => {
            setCreating(false);
            setNotice(message);
            // Current and upcoming come first, so the new one is on page 1.
            if (page !== 1) setPage(1);
            else void load();
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </>
  );
}
