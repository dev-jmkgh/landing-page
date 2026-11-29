'use client';

import { useCallback, useState } from 'react';
import { ButtonSpinner, LoaderBlock, LoadingOverlay } from '@/components/admin/Loader';
import { isApprover, useAdminAccess } from '@/components/admin/useAdminSession';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { formatDateTime } from '@/lib/telecalling';
import { pagesIn, selfServiceApi, type HrNotification } from '@/lib/selfService';
import { EmptyPanel, Pager } from '../telecalling/shared';
import {
  LoadError,
  StatusFilter,
  readFailure,
  readUrlParam,
  useLoad,
  useMyHrNav,
  useUrlParam,
  type MySection,
  type SectionParams,
} from './shared';

/**
 * The employee's HR notifications, newest first: decisions, replies, documents and
 * notices. Opening one marks it read and goes to what it is about.
 */

const PAGE_SIZE = 20;

type Target = { section: MySection; params?: SectionParams };

/** Notices addressed to a manager about someone else's request lead to their approvals. */
const ABOUT_SOMEONE_ELSE = new Set(['leave_submitted', 'leave_cancelled', 'permission_submitted', 'permission_cancelled']);

function targetOf(notice: HrNotification, approver: boolean): Target | null {
  const id = notice.entityId !== null && notice.entityId > 0 ? String(notice.entityId) : null;
  if (notice.kind === 'approval_needed' || notice.entityType === 'approval_task' || ABOUT_SOMEONE_ELSE.has(notice.kind)) {
    return approver ? { section: 'approvals' } : null;
  }
  switch (notice.entityType) {
    case 'leave_request':
      return { section: 'leave', params: id ? { leave: id } : undefined };
    case 'permission_request':
      return { section: 'permission', params: id ? { permission: id } : undefined };
    case 'request':
      return { section: 'requests', params: id ? { request: id } : undefined };
    case 'regularisation':
    case 'attendance_day':
      return { section: 'attendance' };
    case 'hr_payslip':
      return { section: 'payslips' };
    case 'document':
      return { section: 'documents' };
    default:
      return null;
  }
}

export function NotificationsPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const access = useAdminAccess();
  const approver = access ? isApprover(access) : false;
  const { go } = useMyHrNav();
  const [unreadOnly, setUnreadOnly] = useState(() => readUrlParam('unread') === '1');
  const [page, setPage] = useState(() => Math.max(1, Number(readUrlParam('page')) || 1));
  const [marking, setMarking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useUrlParam('unread', unreadOnly ? '1' : null);
  useUrlParam('page', page > 1 ? String(page) : null);

  const loader = useCallback(
    (signal: AbortSignal) => selfServiceApi.notifications.list({ page, pageSize: PAGE_SIZE, unreadOnly }, signal),
    [page, unreadOnly],
  );
  const list = useLoad(loader, onUnauthorized, 'Could not load your notifications.');

  const markLocal = (ids: number[] | 'all', unread: number) =>
    list.setData((current) =>
      current
        ? {
            ...current,
            unread,
            items: current.items.map((item) =>
              ids === 'all' || ids.includes(item.id) ? { ...item, readAt: item.readAt ?? new Date().toISOString() } : item,
            ),
          }
        : current,
    );

  const open = (notice: HrNotification) => {
    if (!notice.readAt) {
      // Marked read in the background; going on to the record does not wait for it.
      selfServiceApi.notifications
        .markRead([notice.id])
        .then((result) => markLocal([notice.id], result.unread))
        .catch((caught: unknown) => {
          readFailure(caught, onUnauthorized, '');
        });
    }
    const target = targetOf(notice, approver);
    if (target) go(target.section, target.params);
  };

  const markAll = async () => {
    setMarking(true);
    setError(null);
    try {
      await selfServiceApi.notifications.markAllRead();
      markLocal('all', 0);
    } catch (caught) {
      const message = readFailure(caught, onUnauthorized, 'They could not be marked as read. Please try again.');
      if (message !== null) setError(message);
    } finally {
      setMarking(false);
    }
  };

  const unread = list.data?.unread ?? 0;

  return (
    <div className="mhr">
      <div className="admin-toolbar">
        <StatusFilter
          label="Show"
          value={unreadOnly ? 'unread' : 'all'}
          options={[
            { value: 'all', label: 'All' },
            { value: 'unread', label: unread > 0 ? `Unread (${unread})` : 'Unread' },
          ]}
          onChange={(next) => {
            setUnreadOnly(next === 'unread');
            setPage(1);
          }}
        />
        {unread > 0 ? (
          <button
            type="button"
            className="btn btn--outline btn--sm"
            disabled={marking}
            aria-busy={marking || undefined}
            onClick={() => void markAll()}
          >
            {marking ? <ButtonSpinner /> : <Icon name="check" size={15} />}
            Mark all as read
          </button>
        ) : null}
      </div>

      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      {list.error ? <LoadError message={list.error} onRetry={list.reload} /> : null}

      {list.data === null ? (
        list.loading ? <LoaderBlock label="Loading your notifications…" /> : null
      ) : list.data.total === 0 ? (
        <EmptyPanel
          title={unreadOnly ? 'All read' : 'No notifications'}
          message={unreadOnly ? 'You have read everything.' : 'Decisions, replies and notices from HR show here.'}
        />
      ) : (
        <LoadingOverlay busy={list.loading}>
          <ul className="mhr-notices">
            {list.data.items.map((notice) => {
              const target = targetOf(notice, approver);
              const body = (
                <>
                  <span className="mhr-notice__title">
                    {notice.readAt ? null : (
                      <>
                        <span className="mhr-notice__dot" aria-hidden="true" />
                        <span className="sr-only">Unread: </span>
                      </>
                    )}
                    {notice.title}
                  </span>
                  {notice.body ? <span className="mhr-notice__body tc-prewrap">{notice.body}</span> : null}
                  <span className="mhr-notice__meta">
                    <time dateTime={notice.createdAt}>{formatDateTime(notice.createdAt)}</time>
                    {target ? (
                      <span className="mhr-notice__go">
                        Open <Icon name="arrowRight" size={13} />
                      </span>
                    ) : null}
                  </span>
                </>
              );
              return (
                <li key={notice.id}>
                  {target || !notice.readAt ? (
                    <button
                      type="button"
                      className="mhr-notice"
                      data-unread={notice.readAt ? undefined : 'true'}
                      onClick={() => open(notice)}
                    >
                      {body}
                    </button>
                  ) : (
                    <div className="mhr-notice">{body}</div>
                  )}
                </li>
              );
            })}
          </ul>
          <Pager
            page={list.data.page}
            totalPages={pagesIn(list.data)}
            total={list.data.total}
            noun="notification"
            busy={list.loading}
            onChange={setPage}
          />
        </LoadingOverlay>
      )}
    </div>
  );
}
