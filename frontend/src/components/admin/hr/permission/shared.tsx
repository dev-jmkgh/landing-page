'use client';

import { useEffect, useState } from 'react';
import { Loader } from '@/components/admin/Loader';
import { formatMonth } from '@/lib/hr';
import { formatCalendarDay } from '@/lib/hrLeave';
import { formatMinutes, permissionAdminApi, type PermissionRequest, type PermissionUsage } from '@/lib/hrPermission';
import { isAbort, readFailure } from '../leave/shared';

/**
 * Pieces shared by the Permission queue, its decision dialog and the "apply for an
 * employee" dialog: one employee's month of permission, and how a slot reads.
 */

/** "Tue, 02 Dec 2026 · 10:00–12:00". */
export function slotText(request: Pick<PermissionRequest, 'workDate' | 'startTime' | 'endTime'>): string {
  return `${formatCalendarDay(request.workDate)} · ${request.startTime}–${request.endTime}`;
}

/**
 * One employee's permission in one month (`YYYY-MM`), re-read whenever either changes.
 * `null` while loading or when there is nothing to load; the error is a sentence.
 */
export function usePermissionUsage(
  userId: number | null,
  month: string | null,
  onUnauthorized: () => void,
): { usage: PermissionUsage | null; loading: boolean; error: string | null } {
  const key = userId !== null && month ? `${userId}:${month}` : null;
  const [state, setState] = useState<{ key: string; usage: PermissionUsage | null; error: string | null } | null>(null);

  useEffect(() => {
    if (userId === null || !month) return undefined;
    const controller = new AbortController();
    const current = `${userId}:${month}`;
    permissionAdminApi
      .usage(userId, month, controller.signal)
      .then((usage) => setState({ key: current, usage, error: null }))
      .catch((caught: unknown) => {
        if (isAbort(caught)) return;
        const message = readFailure(caught, onUnauthorized, 'Could not load the month’s permission.');
        if (message !== null) setState({ key: current, usage: null, error: message });
      });
    return () => controller.abort();
  }, [userId, month, onUnauthorized]);

  const settled = state !== null && state.key === key ? state : null;
  return { usage: settled?.usage ?? null, loading: key !== null && settled === null, error: settled?.error ?? null };
}

/**
 * The month at a glance — allowance, approved, waiting, left — and what this request would
 * make of it.
 *
 * `request` is the one being decided (its minutes are already in "waiting" while it is
 * pending) or, in the apply dialog, the one about to be added (not yet in any figure).
 */
export function UsageSummary({
  usage,
  loading,
  error,
  employeeName,
  request,
}: {
  usage: PermissionUsage | null;
  loading: boolean;
  error: string | null;
  employeeName: string;
  request?: { minutes: number; status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'draft' } | null;
}) {
  if (loading) return <Loader inline size="sm" label="Loading the month…" />;
  if (error) return <p className="tc-dialog__note">{error}</p>;
  if (!usage) return null;

  const month = formatMonth(usage.month);

  if (usage.limitMinutes <= 0) {
    return (
      <p className="field__error" role="alert">
        Permission is switched off: the monthly allowance is 0 hours in HR settings (Organisation → HR
        settings). Nothing can be approved until it is set.
      </p>
    );
  }

  const minutes = request?.minutes ?? 0;
  /* What the server counts on approving: what is already APPROVED, plus this one. */
  const afterApproving = usage.approvedMinutes + minutes;
  /* What it counts on asking: approved and waiting together, plus this one. */
  const afterAsking = usage.approvedMinutes + usage.pendingMinutes + minutes;

  return (
    <>
      <div className="hrl-balance-strip">
        <UsageFigure label="Allowance" minutes={usage.limitMinutes} />
        <UsageFigure label="Approved" minutes={usage.approvedMinutes} />
        <UsageFigure label="Waiting" minutes={usage.pendingMinutes} />
        <UsageFigure label="Left" minutes={usage.availableMinutes} bad={usage.availableMinutes < 0} />
      </div>
      <p className="tc-dialog__note">
        {formatMinutes(usage.approvedMinutes)} of {formatMinutes(usage.limitMinutes)} used in {month}
        {usage.pendingMinutes > 0
          ? `, and ${formatMinutes(usage.pendingMinutes)} waiting for a decision${
              request?.status === 'pending' ? ' (this request included)' : ''
            }`
          : ''}
        .
      </p>
      {request?.status === 'pending' ? (
        afterApproving > usage.limitMinutes ? (
          <p className="field__error" role="alert">
            Approving this would take {employeeName} to {formatMinutes(afterApproving)} approved in {month}, past the{' '}
            {formatMinutes(usage.limitMinutes)} allowance, so it will be refused.
          </p>
        ) : (
          <p className="tc-dialog__note">
            After approving: {formatMinutes(afterApproving)} of {formatMinutes(usage.limitMinutes)} approved in {month}.
          </p>
        )
      ) : request?.status === 'draft' && minutes > 0 ? (
        <p className={afterAsking > usage.limitMinutes ? 'field__error' : 'tc-dialog__note'}>
          With this one: {formatMinutes(afterAsking)} of {formatMinutes(usage.limitMinutes)} approved or asked for in{' '}
          {month}.
        </p>
      ) : null}
    </>
  );
}

function UsageFigure({ label, minutes, bad = false }: { label: string; minutes: number; bad?: boolean }) {
  return (
    <div className="hrl-balance-strip__item" data-tone={bad ? 'bad' : undefined}>
      <span className="hrl-balance-strip__value">{formatMinutes(minutes)}</span>
      <span className="hrl-balance-strip__label">{label}</span>
    </div>
  );
}
