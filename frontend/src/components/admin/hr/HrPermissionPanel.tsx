'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CellActions, CellStack, DataTable } from '@/components/admin/DataTable';
import { LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import type { HrPaginated } from '@/lib/hr';
import { formatCalendarDay } from '@/lib/hrLeave';
import {
  PERMISSION_STATUSES,
  PERMISSION_STATUS_LABELS,
  PERMISSION_STATUS_TONE,
  formatMinutes,
  permissionAdminApi,
  type PermissionRequest,
  type PermissionStatus,
} from '@/lib/hrPermission';
import { DateTimeCell, EmptyPanel, Pager, Tag, TableSkeleton } from '../telecalling/shared';
import { isAbort, pageCount, readFailure, readUrlEnum, useUrlParam } from './leave/shared';
import { AddedBy, PanelNoticeAlert, useHrCan, type PanelNotice } from './onbehalf/shared';
import { ApplyPermissionDialog } from './permission/ApplyPermissionDialog';
import { PermissionRequestDialog, type PermissionIntent } from './permission/PermissionRequestDialog';

/**
 * Permission: a few hours off within a working day, asked for in the HR app (or added here
 * for an employee) and decided by HR.
 *
 * The queue is pending first and oldest first within them, so the request that has waited
 * longest is at the top; decided ones follow, newest first. One server page at a time.
 *
 * Decisions go through the request dialog rather than straight from the row, because a
 * decision needs the employee's month in view — the approved hours may not pass the
 * monthly allowance — and a rejection needs a reason they will read.
 *
 * Approved hours count as worked when the day is judged, so a two-hour permission never
 * turns a day into a half day or an absence.
 */

const PAGE_SIZE = 20;

type StatusFilter = PermissionStatus | 'all';

const STATUS_FILTERS: { key: StatusFilter; label: string }[] = [
  ...PERMISSION_STATUSES.map((status) => ({ key: status as StatusFilter, label: PERMISSION_STATUS_LABELS[status] })),
  { key: 'all', label: 'All' },
];

const STATUS_KEYS: readonly StatusFilter[] = STATUS_FILTERS.map((option) => option.key);

export function HrPermissionPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const can = useHrCan();
  const canDecide = can('hrm.permission.approve');
  const canApply = can('hrm.permission.create');

  const [status, setStatus] = useState<StatusFilter>(() => readUrlEnum('permissionStatus', STATUS_KEYS, 'pending'));
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [page, setPage] = useState(1);

  const [data, setData] = useState<HrPaginated<PermissionRequest> | null>(null);
  const [pendingCount, setPendingCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<PanelNotice | null>(null);
  const [open, setOpen] = useState<{ request: PermissionRequest; intent: PermissionIntent } | null>(null);
  const [applying, setApplying] = useState(false);

  const abort = useRef<AbortController | null>(null);

  useUrlParam('permissionStatus', status === 'pending' ? null : status);

  /* The search box, debounced; the page resets only when the settled text changes. */
  useEffect(() => {
    const next = search.trim();
    if (next === debounced) return undefined;
    const timer = window.setTimeout(() => {
      setDebounced(next);
      setPage(1);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [search, debounced]);

  const query = useMemo(
    () => ({ status, q: debounced || undefined, page, pageSize: PAGE_SIZE }),
    [status, debounced, page],
  );

  const load = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;

    setLoading(true);
    setError(null);

    try {
      const result = await permissionAdminApi.list(query, controller.signal);
      // Past the end — the last row of the last page was just decided away: step back.
      if (result.items.length === 0 && result.total > 0 && query.page > 1) {
        setPage(pageCount(result));
        return;
      }
      setData(result);
    } catch (caught) {
      if (isAbort(caught)) return;
      const message = readFailure(caught, onUnauthorized, 'Could not load permission requests.');
      if (message !== null) setError(message);
    } finally {
      if (abort.current === controller) setLoading(false);
    }
  }, [query, onUnauthorized]);

  /**
   * The badge, loaded separately and allowed to fail quietly: a missing badge is a far
   * smaller problem than an error banner over a working screen.
   */
  const refreshCount = useCallback(async () => {
    try {
      setPendingCount(await permissionAdminApi.pendingCount());
    } catch {
      setPendingCount(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void refreshCount();
  }, [refreshCount]);

  useEffect(() => () => abort.current?.abort(), []);

  const closeDialog = useCallback(() => setOpen(null), []);

  const handleDecided = useCallback(
    (_decided: PermissionRequest, message: string) => {
      setOpen(null);
      setNotice({ variant: 'success', text: message });
      void refreshCount();
      // Reloaded rather than patched: on the Pending filter the row leaves the list.
      void load();
    },
    [load, refreshCount],
  );

  const handleApplied = useCallback(
    (_request: PermissionRequest, next: PanelNotice) => {
      setApplying(false);
      setNotice(next);
      void refreshCount();
      void load();
    },
    [load, refreshCount],
  );

  const filtered = debounced !== '';

  const empty =
    status === 'pending' && !filtered
      ? {
          title: 'Nothing waiting',
          message: 'When an employee asks for permission in the HR app, the request appears here.',
        }
      : {
          title: 'No permission requests here',
          message: filtered ? 'Nothing matches this search. Clear it to see more.' : 'No requests have this status yet.',
        };

  return (
    <>
      <div className="admin-toolbar">
        <div className="tc-segmented" role="group" aria-label="Permission request status">
          {STATUS_FILTERS.map((option) => (
            <button
              key={option.key}
              type="button"
              className="tc-segmented__button"
              aria-pressed={status === option.key}
              onClick={() => {
                if (option.key === status) return;
                setStatus(option.key);
                setPage(1);
              }}
            >
              {option.label}
              {option.key === 'pending' && pendingCount !== null && pendingCount > 0 ? (
                <span className="hrl-count">
                  {pendingCount}
                  <span className="sr-only"> waiting</span>
                </span>
              ) : null}
            </button>
          ))}
        </div>

        <div className="admin-filters">
          <div className="field">
            <label className="field__label" htmlFor="hrpm-search">
              Search
            </label>
            <input
              id="hrpm-search"
              className="input"
              type="search"
              value={search}
              placeholder="Name, email or code"
              onChange={(event) => setSearch(event.target.value)}
              style={{ minWidth: '13rem' }}
            />
          </div>

          <button type="button" className="btn btn--outline" onClick={() => void load()}>
            <Icon name="refresh" size={16} />
            Refresh
          </button>

          {canApply ? (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setNotice(null);
                setApplying(true);
              }}
            >
              <Icon name="add" size={16} />
              Apply for an employee
            </button>
          ) : null}
        </div>
      </div>

      <p className="hrl-filter-hint">
        A few hours off within a working day. Approved hours count as worked, so the day is not marked as a half
        day or absent. Pending requests come first, the longest-waiting at the top.
      </p>

      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      <PanelNoticeAlert notice={notice} />

      {data === null ? (
        loading ? (
          <TableSkeleton />
        ) : null
      ) : (
        <LoadingOverlay busy={loading}>
          {data.items.length === 0 ? (
            <EmptyPanel
              title={empty.title}
              message={empty.message}
              actionLabel={filtered ? 'Clear search' : undefined}
              onAction={
                filtered
                  ? () => {
                      setSearch('');
                      setDebounced('');
                      setPage(1);
                    }
                  : undefined
              }
            />
          ) : (
            <DataTable
              rows={data.items}
              rowKey={(row) => row.id}
              minWidth="72rem"
              caption="Permission requests, with the employee, day, hours, reason, status and actions"
              onRowDoubleClick={(row) => setOpen({ request: row, intent: 'view' })}
              rowTitle={() => 'Double-click to open the request'}
              columns={[
                {
                  key: 'employee',
                  header: 'Employee',
                  width: '13rem',
                  render: (row) => (
                    <CellStack
                      primary={
                        <button
                          type="button"
                          className="tc-link-button"
                          onClick={() => setOpen({ request: row, intent: 'view' })}
                        >
                          {row.employeeName}
                        </button>
                      }
                    >
                      <span className="tc-muted tc-mono">{row.employeeCode}</span>
                      <AddedBy via={row.createdVia} name={row.createdByName} />
                    </CellStack>
                  ),
                },
                {
                  key: 'when',
                  header: 'When',
                  width: '11rem',
                  render: (row) => (
                    <CellStack
                      primary={formatCalendarDay(row.workDate)}
                      secondary={`${row.startTime}–${row.endTime} · ${formatMinutes(row.minutes)}`}
                    />
                  ),
                },
                {
                  /* No width: the column that absorbs whatever space is left. */
                  key: 'reason',
                  header: 'Reason',
                  render: (row) => (
                    <CellStack
                      primary={
                        <span className="tc-note" title={row.reason}>
                          {row.reason}
                        </span>
                      }
                      secondary={row.reviewNote ? `Note: ${row.reviewNote}` : undefined}
                    />
                  ),
                },
                {
                  key: 'status',
                  header: 'Status',
                  width: '10rem',
                  render: (row) => (
                    <CellStack
                      primary={
                        <Tag tone={PERMISSION_STATUS_TONE[row.status]}>{PERMISSION_STATUS_LABELS[row.status]}</Tag>
                      }
                      secondary={
                        row.reviewerName && (row.status === 'approved' || row.status === 'rejected')
                          ? `by ${row.reviewerName}`
                          : undefined
                      }
                    />
                  ),
                },
                {
                  key: 'asked',
                  header: 'Asked',
                  width: '7.5rem',
                  render: (row) => <DateTimeCell value={row.createdAt} />,
                },
                {
                  key: 'actions',
                  header: 'Actions',
                  align: 'end',
                  width: '12.5rem',
                  render: (row) => (
                    <CellActions>
                      {row.status === 'pending' && canDecide ? (
                        <>
                          <button
                            type="button"
                            className="btn btn--primary btn--sm"
                            onClick={() => setOpen({ request: row, intent: 'approve' })}
                            aria-label={`Approve ${row.employeeName}'s permission`}
                          >
                            <Icon name="check" size={15} />
                            Approve
                          </button>
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            onClick={() => setOpen({ request: row, intent: 'reject' })}
                            aria-label={`Reject ${row.employeeName}'s permission`}
                          >
                            Reject
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn--outline btn--sm"
                          onClick={() => setOpen({ request: row, intent: 'view' })}
                          aria-label={`View ${row.employeeName}'s request`}
                        >
                          View
                        </button>
                      )}
                    </CellActions>
                  ),
                },
              ]}
            />
          )}
        </LoadingOverlay>
      )}

      {data && data.items.length > 0 ? (
        <Pager
          page={data.page}
          totalPages={pageCount(data)}
          total={data.total}
          noun="request"
          busy={loading}
          onChange={setPage}
        />
      ) : null}

      {open ? (
        <PermissionRequestDialog
          key={`${open.request.id}-${open.intent}`}
          request={open.request}
          intent={open.intent}
          canDecide={canDecide}
          onClose={closeDialog}
          onDecided={handleDecided}
          onUnauthorized={onUnauthorized}
        />
      ) : null}

      {applying ? (
        <ApplyPermissionDialog
          canApprove={canDecide}
          onClose={() => setApplying(false)}
          onApplied={handleApplied}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </>
  );
}
