'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CellActions, CellStack, DataTable } from '@/components/admin/DataTable';
import { LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { pageCount } from '@/lib/hr';
import type { HrEmployeeOption } from '@/lib/hrLeave';
import { hierarchyAdminApi, type ReportEntry, type ReportsPage } from '@/lib/hrWorkflow';
import { EmptyPanel, Pager, Tag, TableSkeleton } from '../../telecalling/shared';
import { EmployeePicker } from '../leave/EmployeePicker';
import { readUrlId, readUrlParam, useUrlParam } from '../leave/shared';
import { onBehalfSearch, useHrCan } from '../onbehalf/shared';
import { isAbort } from '../people/shared';
import { ChainCard } from './ChainCard';

/**
 * The org tree, one level at a time: the people at the top (who report to nobody), and from
 * any of them down to their direct reports, with breadcrumbs back up. Each level is a
 * server page, searchable by name or code, and each person says how many report to them.
 *
 * Who reports to whom is set on the employee record; this screen shows it. A person's
 * reporting line upwards opens beside the table.
 *
 * The level, search, page and the person whose line is open are kept in the address
 * (`?under=`, `?orgQ=`, `?orgPage=`, `?orgPerson=`). A pasted link rebuilds the breadcrumbs
 * from the reporting line of the person at that level.
 */

const PAGE_SIZE = 25;
const SEARCH_DELAY_MS = 300;

type Crumb = { userId: number; name: string };
type Person = { userId: number; name?: string; employeeCode?: string };

export function OrgChartTab({ onUnauthorized }: { onUnauthorized: () => void }) {
  const can = useHrCan();
  /* Looking anyone up needs an employee search this account may use. */
  const lookupSearch = can('hrm.employees.view')
    ? undefined
    : [
          'hrm.hierarchy.manage',
          'hrm.leave.create',
          'hrm.permission.create',
          'hrm.corrections.create',
          'hrm.requests.create',
        ].some(can)
      ? onBehalfSearch
      : null;

  const [under, setUnder] = useState<number | null>(() => readUrlId('under'));
  const [trail, setTrail] = useState<Crumb[] | null>(() => (readUrlId('under') === null ? [] : null));
  const [q, setQ] = useState(() => readUrlParam('orgQ') ?? '');
  const [typed, setTyped] = useState(q);
  const [page, setPage] = useState(() => {
    const value = Number(readUrlParam('orgPage'));
    return Number.isInteger(value) && value > 1 ? value : 1;
  });
  const [data, setData] = useState<ReportsPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // From a link only the id is known; the reporting line names them when it loads.
  const [selected, setSelected] = useState<Person | null>(() => {
    const userId = readUrlId('orgPerson');
    return userId === null ? null : { userId };
  });
  const [lookup, setLookup] = useState<HrEmployeeOption | null>(null);
  const abort = useRef<AbortController | null>(null);

  useUrlParam('under', under === null ? null : String(under));
  useUrlParam('orgQ', q || null);
  useUrlParam('orgPage', page > 1 ? String(page) : null);
  useUrlParam('orgPerson', selected ? String(selected.userId) : null);

  /* Typing settles into the search after a pause; a new search starts on page 1. */
  useEffect(() => {
    const term = typed.trim();
    if (term === q) return undefined;
    const timer = window.setTimeout(() => {
      setQ(term);
      setPage(1);
    }, SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [typed, q]);

  const load = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    setError(null);
    try {
      const result = await hierarchyAdminApi.reports(
        { managerId: under, q: q || undefined, page, pageSize: PAGE_SIZE },
        controller.signal,
      );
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
      setError(caught instanceof ApiError ? caught.message : 'Could not load the reporting lines.');
    } finally {
      if (abort.current === controller) setLoading(false);
    }
  }, [under, q, page, onUnauthorized]);

  useEffect(() => {
    void load();
    return () => abort.current?.abort();
  }, [load]);

  /*
   * A pasted link knows the level (`under`) but not the names above it: `under`'s reporting
   * line is the trail — the managers above them, top first, then `under` themselves.
   */
  useEffect(() => {
    if (trail !== null || under === null) return undefined;
    const controller = new AbortController();
    hierarchyAdminApi
      .chain(under, controller.signal)
      .then(({ person, chain }) =>
        setTrail([
          ...chain.map((link) => ({ userId: link.userId, name: link.name })).reverse(),
          { userId: person.userId, name: person.name },
        ]),
      )
      .catch((caught: unknown) => {
        if (isAbort(caught)) return;
        setTrail([{ userId: under, name: 'This team' }]);
      });
    return () => controller.abort();
  }, [trail, under]);

  const goTo = (nextTrail: Crumb[]) => {
    setTrail(nextTrail);
    setUnder(nextTrail.length === 0 ? null : nextTrail[nextTrail.length - 1]!.userId);
    setTyped('');
    setQ('');
    setPage(1);
  };

  const openTeam = (row: ReportEntry) => goTo([...(trail ?? []), { userId: row.userId, name: row.name }]);

  const items = data?.items ?? [];
  const levelName = under === null ? 'the top of the company' : `${trail?.[trail.length - 1]?.name ?? 'this person'}’s team`;

  return (
    <>
      <nav className="hrw-crumbs" aria-label="Where you are in the reporting lines">
        <ol>
          <li>
            {under === null ? (
              <span aria-current="page">Top of the company</span>
            ) : (
              <button type="button" className="tc-text-button" onClick={() => goTo([])}>
                Top of the company
              </button>
            )}
          </li>
          {(trail ?? []).map((crumb, index, all) => (
            <li key={crumb.userId}>
              <Icon name="arrowRight" size={12} />
              {index === all.length - 1 ? (
                <span aria-current="page">{crumb.name}</span>
              ) : (
                <button type="button" className="tc-text-button" onClick={() => goTo(all.slice(0, index + 1))}>
                  {crumb.name}
                </button>
              )}
            </li>
          ))}
        </ol>
      </nav>

      <div className="admin-toolbar">
        <div className="field hrw-search">
          <label className="field__label" htmlFor="hrw-org-search">
            Search {under === null ? 'the top level' : 'this team'}
          </label>
          <input
            id="hrw-org-search"
            className="input"
            type="search"
            autoComplete="off"
            value={typed}
            placeholder="Name or employee code"
            onChange={(event) => setTyped(event.target.value)}
          />
        </div>
        <div className="admin-filters">
          {lookupSearch !== null ? (
            <div className="hrw-lookup">
              <EmployeePicker
                label="Anyone’s reporting line"
                value={lookup}
                onChange={(option) => {
                  setLookup(null);
                  if (option) setSelected({ userId: option.id, name: option.name, employeeCode: option.employeeCode });
                }}
                search={lookupSearch}
                onUnauthorized={onUnauthorized}
              />
            </div>
          ) : null}
          <button type="button" className="btn btn--outline" onClick={() => void load()}>
            <Icon name="refresh" size={16} />
            Refresh
          </button>
        </div>
      </div>

      {error ? <FormAlert variant="error">{error}</FormAlert> : null}

      <div className={selected ? 'hrw-org hrw-org--with-chain' : 'hrw-org'}>
        <div className="hrw-org__table">
          {data === null ? (
            loading ? (
              <TableSkeleton rows={5} />
            ) : null
          ) : items.length === 0 ? (
            <EmptyPanel
              title={q ? 'Nobody matches' : 'Nobody here'}
              message={
                q
                  ? `Nobody on ${levelName} matches “${q}”. Search looks at one level at a time.`
                  : under === null
                    ? 'Approved employees who report to nobody appear here.'
                    : 'Nobody reports to them.'
              }
              actionLabel={q ? 'Clear the search' : undefined}
              onAction={
                q
                  ? () => {
                      setTyped('');
                      setQ('');
                      setPage(1);
                    }
                  : undefined
              }
            />
          ) : (
            <LoadingOverlay busy={loading}>
              <DataTable
                rows={items}
                rowKey={(row) => row.userId}
                minWidth="50rem"
                caption={`People reporting to ${levelName}`}
                onRowDoubleClick={(row) => (row.directReports > 0 ? openTeam(row) : undefined)}
                rowTitle={(row) => (row.directReports > 0 ? `Double-click to open ${row.name}’s team` : undefined)}
                columns={[
                  {
                    key: 'person',
                    header: 'Person',
                    render: (row) => (
                      <CellStack primary={row.name} secondary={row.designationName ?? undefined}>
                        <span className="tc-mono tc-muted">{row.employeeCode}</span>
                        {row.isActive ? null : <Tag tone="warn">Switched off</Tag>}
                      </CellStack>
                    ),
                  },
                  {
                    key: 'department',
                    header: 'Department',
                    width: '12rem',
                    render: (row) => row.departmentName ?? <span className="tc-muted">—</span>,
                  },
                  {
                    key: 'reports',
                    header: 'Reports to them',
                    width: '9rem',
                    align: 'end',
                    nowrap: true,
                    render: (row) => (row.directReports === 0 ? <span className="tc-muted">0</span> : row.directReports),
                  },
                  {
                    key: 'actions',
                    header: <span className="sr-only">Actions</span>,
                    align: 'end',
                    width: '15rem',
                    render: (row) => (
                      <CellActions>
                        {row.directReports > 0 ? (
                          <button
                            type="button"
                            className="btn btn--outline btn--sm"
                            onClick={() => openTeam(row)}
                            aria-label={`Open ${row.name}’s team (${row.directReports})`}
                          >
                            Open team
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          aria-pressed={selected?.userId === row.userId}
                          onClick={() => setSelected({ userId: row.userId, name: row.name, employeeCode: row.employeeCode })}
                          aria-label={`Show ${row.name}’s reporting line`}
                        >
                          Reporting line
                        </button>
                      </CellActions>
                    ),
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
              noun="person"
              nounPlural="people"
              busy={loading}
              onChange={setPage}
            />
          ) : null}
        </div>

        {selected ? (
          <ChainCard
            key={selected.userId}
            person={selected}
            onClose={() => setSelected(null)}
            onUnauthorized={onUnauthorized}
          />
        ) : null}
      </div>
    </>
  );
}
