'use client';

import { useCallback, useState } from 'react';
import { useDialogs } from '@/components/admin/ConfirmDialog';
import { CellStack, DataTable, type Column } from '@/components/admin/DataTable';
import { ButtonSpinner, LoaderBlock, LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { formatCalendarDay, formatDays, formatLeaveRange, HALF_DAY_LABELS, LEAVE_KIND_LABELS } from '@/lib/hrLeave';
import { formatDate, formatDateTime } from '@/lib/telecalling';
import { pagesIn, selfServiceApi, type LeaveRequest, type LeaveStatus } from '@/lib/selfService';
import { DateTimeCell, EmptyPanel, Pager } from '../telecalling/shared';
import { ApprovalProgress } from './ApprovalProgress';
import { LeaveApplyDialog } from './LeaveApplyDialog';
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
  useLoad,
  useUrlParam,
} from './shared';

/**
 * The employee's leave, work from home and field work: their requests a page at a time,
 * one request in full with its approval progress, and the form to apply.
 *
 * No balance is shown anywhere: that is for HR to see.
 */

const PAGE_SIZE = 15;

type Filter = LeaveStatus | 'all';
const FILTERS: readonly { value: Filter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'pending', label: 'Pending' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Declined' },
  { value: 'cancelled', label: 'Cancelled' },
];
const FILTER_VALUES = FILTERS.map((filter) => filter.value);

function typeLine(request: LeaveRequest): string {
  return request.leaveType.kind === 'leave'
    ? request.leaveType.name
    : `${request.leaveType.name} (${LEAVE_KIND_LABELS[request.leaveType.kind]})`;
}

function datesLine(request: { startDate: string; endDate: string; halfDay: LeaveRequest['halfDay'] }): string {
  const range = formatLeaveRange(request.startDate, request.endDate);
  return request.halfDay === 'none' ? range : `${range}, ${HALF_DAY_LABELS[request.halfDay].toLowerCase()}`;
}

export function LeavePanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [status, setStatus] = useState<Filter>(() => readUrlEnum('status', FILTER_VALUES, 'all'));
  const [page, setPage] = useState(() => Math.max(1, Number(readUrlParam('page')) || 1));
  const [openId, setOpenId] = useState<number | null>(() => readUrlId('leave'));
  const [applying, setApplying] = useState(() => readUrlParam('apply') === '1');
  const [notice, setNotice] = useState<string | null>(null);

  useUrlParam('status', status === 'all' ? null : status);
  useUrlParam('page', page > 1 ? String(page) : null);
  useUrlParam('leave', openId === null ? null : String(openId));
  useUrlParam('apply', applying ? '1' : null);

  const loader = useCallback(
    (signal: AbortSignal) => selfServiceApi.leave.requests({ status, page, pageSize: PAGE_SIZE }, signal),
    [status, page],
  );
  const list = useLoad(loader, onUnauthorized, 'Could not load your leave.');

  const columns: Column<LeaveRequest>[] = [
    {
      key: 'type',
      header: 'What',
      render: (row) => (
        <CellStack
          primary={
            <button type="button" className="tc-link-button hrl-subject-link" onClick={() => setOpenId(row.id)}>
              {typeLine(row)}
            </button>
          }
        >
          <AddedBy via={row.createdVia} name={row.createdByName} />
        </CellStack>
      ),
    },
    {
      key: 'dates',
      header: 'Dates',
      width: '14rem',
      render: (row) => <CellStack primary={datesLine(row)} secondary={formatDays(row.days)} />,
    },
    { key: 'status', header: 'Status', width: '8rem', render: (row) => <DecisionTag status={row.status} /> },
    { key: 'sent', header: 'Sent', width: '8rem', render: (row) => <DateTimeCell value={row.createdAt} /> },
  ];

  if (openId !== null) {
    return (
      <LeaveDetail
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
          Apply
        </button>
      </div>

      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}
      {list.error ? <LoadError message={list.error} onRetry={list.reload} /> : null}

      {list.data === null ? (
        list.loading ? <LoaderBlock label="Loading your leave…" /> : null
      ) : list.data.total === 0 ? (
        <EmptyPanel
          title={status === 'all' ? 'No requests yet' : 'Nothing here'}
          message={
            status === 'all'
              ? 'Leave, work from home and field work you apply for show here.'
              : 'No requests with this status. Choose All to see every request.'
          }
        />
      ) : (
        <LoadingOverlay busy={list.loading}>
          <DataTable
            columns={columns}
            rows={list.data.items}
            rowKey={(row) => row.id}
            minWidth="44rem"
            caption="Your leave requests"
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
        <LeaveApplyDialog
          onClose={() => setApplying(false)}
          onApplied={(request, deduplicated) => {
            setApplying(false);
            setNotice(
              deduplicated
                ? 'That request was already sent.'
                : `Sent. ${request.leaveType.name}, ${formatLeaveRange(request.startDate, request.endDate)}, is waiting for a decision.`,
            );
            setOpenId(request.id);
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */

function LeaveDetail({
  id,
  sentNotice,
  onBack,
  onUnauthorized,
}: {
  id: number;
  /** What to say when it was just sent. */
  sentNotice: string | null;
  onBack: () => void;
  onUnauthorized: () => void;
}) {
  const dialogs = useDialogs();
  const loader = useCallback((signal: AbortSignal) => selfServiceApi.leave.request(id, signal), [id]);
  const { data: request, loading, error, reload, setData } = useLoad(loader, onUnauthorized, 'Could not load this request.');
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(sentNotice);
  const [progressKey, setProgressKey] = useState(0);

  const cancel = async (current: LeaveRequest) => {
    const approved = current.status === 'approved';
    const confirmed = await dialogs.confirm({
      title: approved ? 'Cancel approved leave?' : 'Cancel this request?',
      message: approved
        ? 'Your leave will be withdrawn. You would need to apply again to take it.'
        : 'It will be withdrawn before anyone decides on it.',
      confirmLabel: 'Cancel request',
      cancelLabel: 'Keep it',
      danger: true,
    });
    if (!confirmed) return;

    setCancelling(true);
    setActionError(null);
    try {
      const updated = await selfServiceApi.leave.cancel(current.id);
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
        <DetailHead backLabel="All my leave" onBack={onBack} title="Leave request" />
        {error ? <LoadError message={error} onRetry={reload} /> : loading ? <LoaderBlock label="Loading the request…" /> : null}
      </div>
    );
  }

  const decided = decisionLine(request, formatDate);

  return (
    <div className="hrl-detail">
      <DetailHead
        backLabel="All my leave"
        onBack={onBack}
        eyebrow={LEAVE_KIND_LABELS[request.leaveType.kind]}
        title={request.leaveType.name}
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
              {request.status === 'approved' ? 'Cancel this leave' : 'Cancel request'}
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
              <Fact label={request.requested ? 'Dates approved' : 'Dates'}>
                {datesLine(request)}
                {request.requested ? (
                  <span className="mhr-fact-note">
                    You asked for {datesLine(request.requested)} ({formatDays(request.requested.days)}).
                  </span>
                ) : null}
              </Fact>
              <Fact label="Working days">
                {formatDays(request.days)}
                <span className="mhr-fact-note">Holidays and weekly offs are not counted.</span>
              </Fact>
              {request.compOffEarnedOn ? (
                <Fact label="For the day worked">{formatCalendarDay(request.compOffEarnedOn)}</Fact>
              ) : null}
              {request.unpaidDays !== null && request.unpaidDays > 0 ? (
                <Fact label="Unpaid (loss of pay)">
                  {formatDays(request.unpaidDays)}
                  {request.unpaidFrom ? (
                    <span className="mhr-fact-note">
                      From {formatCalendarDay(request.unpaidFrom)}.{' '}
                      {request.paidDays ? `The first ${formatDays(request.paidDays)} are paid leave.` : 'None of it is paid leave.'}
                    </span>
                  ) : null}
                </Fact>
              ) : null}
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
          </section>
        </div>
        <div className="hrl-detail__aside">
          <ApprovalProgress
            recordType="leave_request"
            recordId={request.id}
            refreshKey={progressKey}
            onUnauthorized={onUnauthorized}
          />
        </div>
      </div>
    </div>
  );
}
