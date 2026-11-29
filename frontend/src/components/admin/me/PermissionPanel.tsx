'use client';

import { useCallback, useState } from 'react';
import { useDialogs } from '@/components/admin/ConfirmDialog';
import { CellStack, DataTable, type Column } from '@/components/admin/DataTable';
import { ButtonSpinner, LoaderBlock, LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { minutesAsHours } from '@/lib/hr';
import { formatCalendarDay } from '@/lib/hrLeave';
import { formatDate, formatDateTime } from '@/lib/telecalling';
import { pagesIn, selfServiceApi, type PermissionPolicy, type PermissionRequest, type PermissionStatus } from '@/lib/selfService';
import { DateTimeCell, EmptyPanel, Pager } from '../telecalling/shared';
import { ApprovalProgress } from './ApprovalProgress';
import { PermissionApplyDialog } from './PermissionApplyDialog';
import {
  AddedBy,
  DecisionTag,
  DetailHead,
  Fact,
  LoadError,
  StatusFilter,
  decisionLine,
  readFailure,
  readUrlEnum,
  readUrlId,
  readUrlParam,
  slotText,
  useLoad,
  useUrlParam,
} from './shared';

/**
 * Permission: a few hours off within a working day. The company's policy is shown ("Up to
 * 4h a month"), never what is left of it — that is for HR to see.
 */

const PAGE_SIZE = 15;

type Filter = PermissionStatus | 'all';
const FILTERS: readonly { value: Filter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'pending', label: 'Pending' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Declined' },
  { value: 'cancelled', label: 'Cancelled' },
];
const FILTER_VALUES = FILTERS.map((filter) => filter.value);

function policyLine(policy: PermissionPolicy): string {
  return `A few hours off within a working day. Up to ${minutesAsHours(policy.monthlyMinutes)} a month.`;
}

export function PermissionPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const policyLoader = useCallback((signal: AbortSignal) => selfServiceApi.permissions.policy(signal), []);
  const policy = useLoad(policyLoader, onUnauthorized, 'Could not load the permission policy.');

  if (policy.data === null) {
    if (policy.error) return <LoadError message={policy.error} onRetry={policy.reload} />;
    return <LoaderBlock label="Loading…" />;
  }

  if (!policy.data.enabled) {
    return (
      <EmptyPanel
        title="Permission is not offered"
        message="Asking for a few hours off within a working day is not available at JMK. For a full or half day, apply for leave."
      />
    );
  }

  return <PermissionList policy={policy.data} onUnauthorized={onUnauthorized} />;
}

function PermissionList({ policy, onUnauthorized }: { policy: PermissionPolicy; onUnauthorized: () => void }) {
  const [status, setStatus] = useState<Filter>(() => readUrlEnum('status', FILTER_VALUES, 'all'));
  const [page, setPage] = useState(() => Math.max(1, Number(readUrlParam('page')) || 1));
  const [openId, setOpenId] = useState<number | null>(() => readUrlId('permission'));
  const [applying, setApplying] = useState(() => readUrlParam('apply') === '1');
  const [notice, setNotice] = useState<string | null>(null);

  useUrlParam('status', status === 'all' ? null : status);
  useUrlParam('page', page > 1 ? String(page) : null);
  useUrlParam('permission', openId === null ? null : String(openId));
  useUrlParam('apply', applying ? '1' : null);

  const loader = useCallback(
    (signal: AbortSignal) => selfServiceApi.permissions.requests({ status, page, pageSize: PAGE_SIZE }, signal),
    [status, page],
  );
  const list = useLoad(loader, onUnauthorized, 'Could not load your permission requests.');

  const columns: Column<PermissionRequest>[] = [
    {
      key: 'day',
      header: 'Day',
      render: (row) => (
        <CellStack
          primary={
            <button type="button" className="tc-link-button hrl-subject-link" onClick={() => setOpenId(row.id)}>
              {formatCalendarDay(row.workDate)}
            </button>
          }
        >
          <AddedBy via={row.createdVia} name={row.createdByName} />
        </CellStack>
      ),
    },
    {
      key: 'time',
      header: 'Time',
      width: '13rem',
      render: (row) => <CellStack primary={slotText(row.startTime, row.endTime)} secondary={minutesAsHours(row.minutes)} />,
    },
    { key: 'status', header: 'Status', width: '8rem', render: (row) => <DecisionTag status={row.status} /> },
    { key: 'sent', header: 'Sent', width: '8rem', render: (row) => <DateTimeCell value={row.createdAt} /> },
  ];

  if (openId !== null) {
    return (
      <PermissionDetail
        id={openId}
        sentNotice={notice}
        onBack={() => {
          setOpenId(null);
          setNotice(null);
          list.reload();
        }}
        onUnauthorized={onUnauthorized}
      />
    );
  }

  return (
    <div className="mhr">
      <p className="mhr-policy">
        <Icon name="hourglass" size={16} />
        {policyLine(policy)}
      </p>

      <div className="admin-toolbar">
        <StatusFilter
          label="Show"
          value={status}
          options={FILTERS}
          onChange={(next) => {
            setStatus(next);
            setPage(1);
          }}
        />
        <button type="button" className="btn btn--primary" onClick={() => setApplying(true)}>
          <Icon name="add" size={16} />
          Ask for permission
        </button>
      </div>

      {list.error ? <LoadError message={list.error} onRetry={list.reload} /> : null}

      {list.data === null ? (
        list.loading ? <LoaderBlock label="Loading your permission requests…" /> : null
      ) : list.data.total === 0 ? (
        <EmptyPanel
          title={status === 'all' ? 'No requests yet' : 'Nothing here'}
          message={
            status === 'all'
              ? 'When you ask for a few hours off, it shows here with its decision.'
              : 'No requests with this status. Choose All to see every request.'
          }
        />
      ) : (
        <LoadingOverlay busy={list.loading}>
          <DataTable
            columns={columns}
            rows={list.data.items}
            rowKey={(row) => row.id}
            minWidth="42rem"
            caption="Your permission requests"
            onRowDoubleClick={(row) => setOpenId(row.id)}
            rowTitle={() => 'Double-click to open'}
          />
          <Pager
            page={list.data.page}
            totalPages={pagesIn(list.data)}
            total={list.data.total}
            noun="request"
            busy={list.loading}
            onChange={setPage}
          />
        </LoadingOverlay>
      )}

      {applying ? (
        <PermissionApplyDialog
          policy={policy}
          onClose={() => setApplying(false)}
          onApplied={(request, deduplicated) => {
            setApplying(false);
            setNotice(
              deduplicated
                ? 'That request was already sent.'
                : `Sent. ${slotText(request.startTime, request.endTime)} on ${formatCalendarDay(request.workDate)} is waiting for a decision.`,
            );
            setOpenId(request.id);
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </div>
  );
}

function PermissionDetail({
  id,
  sentNotice,
  onBack,
  onUnauthorized,
}: {
  id: number;
  sentNotice: string | null;
  onBack: () => void;
  onUnauthorized: () => void;
}) {
  const dialogs = useDialogs();
  const loader = useCallback((signal: AbortSignal) => selfServiceApi.permissions.request(id, signal), [id]);
  const { data: request, loading, error, reload, setData } = useLoad(loader, onUnauthorized, 'Could not load this request.');
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(sentNotice);
  const [progressKey, setProgressKey] = useState(0);

  const cancel = async (current: PermissionRequest) => {
    const confirmed = await dialogs.confirm({
      title: 'Cancel this permission?',
      message:
        current.status === 'approved'
          ? 'It will be withdrawn, and those hours will no longer count as worked.'
          : 'It will be withdrawn before anyone decides on it.',
      confirmLabel: 'Cancel request',
      cancelLabel: 'Keep it',
      danger: true,
    });
    if (!confirmed) return;

    setCancelling(true);
    setActionError(null);
    try {
      const updated = await selfServiceApi.permissions.cancel(current.id);
      setData(() => updated);
      setNotice('Cancelled.');
      setProgressKey((value) => value + 1);
    } catch (caught) {
      const message = readFailure(caught, onUnauthorized, 'It could not be cancelled. Please try again.');
      if (message !== null) setActionError(message);
    } finally {
      setCancelling(false);
    }
  };

  if (!request) {
    return (
      <div className="hrl-detail">
        <DetailHead backLabel="All my permission" onBack={onBack} title="Permission" />
        {error ? <LoadError message={error} onRetry={reload} /> : loading ? <LoaderBlock label="Loading the request…" /> : null}
      </div>
    );
  }

  const decided = decisionLine(request, formatDate);

  return (
    <div className="hrl-detail">
      <DetailHead
        backLabel="All my permission"
        onBack={onBack}
        eyebrow="Permission"
        title={`${slotText(request.startTime, request.endTime)}, ${formatCalendarDay(request.workDate)}`}
        tags={
          <>
            <DecisionTag status={request.status} />
            <AddedBy via={request.createdVia} name={request.createdByName} />
          </>
        }
        actions={
          request.canCancel ? (
            <button
              type="button"
              className="btn btn--outline btn--sm"
              disabled={cancelling}
              aria-busy={cancelling || undefined}
              onClick={() => void cancel(request)}
            >
              {cancelling ? <ButtonSpinner /> : null}
              Cancel request
            </button>
          ) : null
        }
      />

      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}
      {actionError ? <FormAlert variant="error">{actionError}</FormAlert> : null}
      {error ? <LoadError message={error} onRetry={reload} /> : null}

      <div className="hrl-detail__grid">
        <div className="hrl-detail__main">
          <section className="tc-card hrl-card" aria-label="The request">
            <dl className="tc-facts">
              <Fact label="Day">{formatCalendarDay(request.workDate)}</Fact>
              <Fact label="Time">
                {slotText(request.startTime, request.endTime)} ({minutesAsHours(request.minutes)})
              </Fact>
              <Fact label="Reason">
                <span className="tc-prewrap">{request.reason}</span>
              </Fact>
              <Fact label="Sent">{formatDateTime(request.createdAt)}</Fact>
              {decided ? <Fact label="Decision">{decided}</Fact> : null}
              {request.reviewNote ? (
                <Fact label="Note">
                  <span className="tc-prewrap">{request.reviewNote}</span>
                </Fact>
              ) : null}
            </dl>
            {request.status === 'approved' ? (
              <p className="tc-muted">Approved permission counts as hours worked that day.</p>
            ) : null}
          </section>
        </div>
        <div className="hrl-detail__aside">
          <ApprovalProgress
            recordType="permission_request"
            recordId={request.id}
            refreshKey={progressKey}
            onUnauthorized={onUnauthorized}
          />
        </div>
      </div>
    </div>
  );
}
