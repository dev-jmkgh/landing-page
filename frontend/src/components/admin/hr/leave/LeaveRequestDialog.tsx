'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ButtonSpinner, Loader } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { formatDateTime } from '@/lib/telecalling';
import {
  HALF_DAY_LABELS,
  LEAVE_KIND_LABELS,
  LEAVE_STATUS_LABELS,
  LEAVE_STATUS_TONE,
  formatCalendarDate,
  formatDayCount,
  formatDays,
  formatLeaveRange,
  leaveAdminApi,
  type ApprovalChanges,
  type ApprovalPreview,
  type LeaveBalance,
  type LeaveRequest,
} from '@/lib/hrLeave';
import {
  approvesOnlyAStage,
  describePartialApproval,
  workflowRefusal,
  type WorkflowView,
} from '@/lib/hrWorkflow';
import { Tag } from '../../telecalling/shared';
import { WorkflowProgress } from '../workflow/WorkflowProgress';
import { HrDialog, isAbort, writeFailure } from './shared';

/**
 * One leave request: everything about it, and — while it is pending — the decision.
 *
 * The same dialog serves "View", "Approve" and "Reject" from the queue, opened on the
 * step that was asked for. A decision is always made with the request in front of the
 * administrator (dates, days, reason) and the employee's balance for that type.
 *
 * APPROVING MAY CHANGE THE REQUEST. The administrator can approve other dates than those
 * asked for (fewer days, or moved), and for Earned Leave can pay fewer days than the
 * balance would cover. Days past the Earned Leave balance are approved as loss of pay, not
 * refused. Every change is previewed by the server — the same rules the approval itself
 * runs, with the employee row locked — so the split and every reason it would fail are
 * on screen before the click.
 *
 * A note is optional for both decisions, but a rejection without one asks once more:
 * the note is the only explanation the employee gets in the app.
 */

const NOTE_MAX = 500;
const PREVIEW_DELAY_MS = 300;

export type LeaveDecisionIntent = 'view' | 'approve' | 'reject';

export function LeaveRequestDialog({
  request,
  intent,
  onClose,
  onDecided,
  onUnauthorized,
}: {
  request: LeaveRequest;
  intent: LeaveDecisionIntent;
  onClose: () => void;
  onDecided: (decided: LeaveRequest, message: string) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const [step, setStep] = useState<LeaveDecisionIntent>(
    request.status === 'pending' ? intent : 'view',
  );
  const [note, setNote] = useState('');
  const [confirmBlankReject, setConfirmBlankReject] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noteRef = useRef<HTMLTextAreaElement | null>(null);

  /* The request's approval workflow: whether approving now passes only one stage of it. */
  const [workflow, setWorkflow] = useState<WorkflowView | null | undefined>(undefined);
  const [progressKey, setProgressKey] = useState(0);
  const stageOnly = request.status === 'pending' && approvesOnlyAStage(workflow);
  const nextStage =
    stageOnly && workflow ? workflow.stages.find((stage) => stage.stageNo === workflow.currentStageNo + 1) : undefined;

  const accrual = request.leaveType.monthlyAccrual;
  const canChangeDates = !request.leaveType.isCompOff;

  /* The changes an approval may make. Blank paid days means "as many as the balance covers". */
  const [startDate, setStartDate] = useState(request.startDate);
  const [endDate, setEndDate] = useState(request.endDate);
  const [paidDays, setPaidDays] = useState('');
  const datesChanged = startDate !== request.startDate || endDate !== request.endDate;
  const paidParsed = paidDays.trim() === '' ? null : Number(paidDays);
  const paidInvalid = paidParsed !== null && (!Number.isInteger(paidParsed) || paidParsed < 0 || paidParsed > 365);

  // Only the approval that decides the request may change its dates or paid days.
  const changes: ApprovalChanges = stageOnly
    ? {}
    : {
        ...(datesChanged ? { startDate, endDate } : {}),
        ...(accrual && paidParsed !== null && !paidInvalid ? { paidDays: paidParsed } : {}),
      };
  const changesKey = JSON.stringify(changes);

  /* The employee's balance for this type, in the year the leave starts. Advice only. */
  const year = Number(request.startDate.slice(0, 4));
  const [balance, setBalance] = useState<LeaveBalance | null | 'none'>(null);

  useEffect(() => {
    if (request.leaveType.kind !== 'leave') {
      setBalance('none');
      return undefined;
    }
    const controller = new AbortController();
    leaveAdminApi
      .allocations(request.userId, year, controller.signal)
      .then((result) =>
        setBalance(result.items.find((item) => item.leaveType.id === request.leaveType.id) ?? 'none'),
      )
      .catch((caught: unknown) => {
        if (isAbort(caught)) return;
        // Without the balance the decision can still be made; the server checks it anyway.
        setBalance('none');
      });
    return () => controller.abort();
  }, [request.userId, request.leaveType.id, request.leaveType.kind, year]);

  /* What approving would do, asked of the server whenever the changes settle. */
  const [preview, setPreview] = useState<ApprovalPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const pending = request.status === 'pending';

  useEffect(() => {
    if (!pending || step !== 'approve') return undefined;
    if (!startDate || !endDate || paidInvalid) {
      setPreview(null);
      return undefined;
    }
    const controller = new AbortController();
    setPreviewing(true);
    const timer = window.setTimeout(() => {
      leaveAdminApi
        .approvalPreview(request.id, JSON.parse(changesKey) as ApprovalChanges, controller.signal)
        .then((result) => {
          setPreview(result);
          setPreviewError(null);
        })
        .catch((caught: unknown) => {
          if (isAbort(caught)) return;
          setPreview(null);
          setPreviewError(
            writeFailure(caught, onUnauthorized, 'Only an administrator can approve leave.', 'Could not work out the approval.'),
          );
        })
        .finally(() => {
          if (!controller.signal.aborted) setPreviewing(false);
        });
    }, PREVIEW_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [pending, step, request.id, changesKey, startDate, endDate, paidInvalid, onUnauthorized]);

  useEffect(() => {
    if (step === 'reject') noteRef.current?.focus();
  }, [step]);

  const trimmed = note.trim();
  const approvalBlocked =
    previewing || paidInvalid || !preview || preview.problems.length > 0 || preview.days === 0;

  const decide = async (decision: 'approve' | 'reject') => {
    if (trimmed.length > NOTE_MAX) {
      setError(`Keep the note to ${NOTE_MAX} characters or fewer.`);
      return;
    }
    if (decision === 'reject' && !trimmed && !confirmBlankReject) {
      setConfirmBlankReject(true);
      noteRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      let decided: LeaveRequest;
      if (decision === 'approve') {
        const result = await leaveAdminApi.approve(request.id, trimmed, changes);
        decided = result.request;
        const outcome = result.workflow?.outcome;
        if (outcome === 'stage' || outcome === 'waiting') {
          // One stage passed; the request is still pending, waiting for the next approver.
          const next = await describePartialApproval('leave_request', request.id, outcome);
          onDecided(
            decided,
            `${request.employeeName}'s ${request.leaveType.name.toLowerCase()} (${formatLeaveRange(
              decided.startDate,
              decided.endDate,
            )}): ${next}`,
          );
          return;
        }
      } else {
        decided = await leaveAdminApi.reject(request.id, trimmed);
      }
      const unpaid =
        decided.unpaidDays && decided.unpaidDays > 0
          ? ` ${formatDays(decided.unpaidDays)} ${decided.unpaidDays === 1 ? 'is' : 'are'} unpaid (loss of pay).`
          : '';
      onDecided(
        decided,
        decision === 'approve'
          ? `${request.employeeName}'s ${request.leaveType.name.toLowerCase()} (${formatLeaveRange(
              decided.startDate,
              decided.endDate,
            )}) is approved.${unpaid} They are notified in the HR app.`
          : `${request.employeeName}'s ${request.leaveType.name.toLowerCase()} request was rejected. They are notified in the HR app.`,
      );
    } catch (caught) {
      // Waiting for someone else, or their own request: the workflow's own sentence.
      const refusal = workflowRefusal(caught);
      if (refusal) {
        setError(refusal);
        setProgressKey((key) => key + 1);
        return;
      }
      const message = writeFailure(
        caught,
        onUnauthorized,
        'Only an administrator can approve or reject leave. You can see the request, but not decide it.',
        'That decision could not be saved.',
      );
      if (message !== null) setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  /*
   * A quota type's room after approving, computed the way the server checks it:
   * entitlement minus what is already APPROVED minus this request. Earned Leave is not
   * refused for want of balance, so it has the paid / unpaid split instead.
   */
  const leftAfterApproval =
    pending &&
    !accrual &&
    balance !== null &&
    balance !== 'none' &&
    balance.tracked &&
    balance.entitled !== null
      ? Math.round((balance.entitled - balance.used - request.days) * 10) / 10
      : null;

  const approveLabel = stageOnly
    ? 'Approve this stage'
    : preview && !approvalBlocked
      ? `Approve ${formatDayCount(preview.days)} ${preview.days <= 1 ? 'day' : 'days'}`
      : 'Approve';

  return (
    <HrDialog
      title={
        step === 'approve' ? 'Approve leave' : step === 'reject' ? 'Reject leave' : 'Leave request'
      }
      eyebrow={`Leave request #${request.id}`}
      sub={`${request.employeeName} · ${request.employeeCode}`}
      label={`Leave request from ${request.employeeName}`}
      onClose={onClose}
    >
      <div className="tc-dialog__body">
        {error ? <FormAlert variant="error">{error}</FormAlert> : null}

        <dl className="tc-facts">
          <dt>Employee</dt>
          <dd>
            <span>{request.employeeName}</span>
            <span className="tc-mono">{request.employeeCode}</span>
          </dd>

          <dt>Type</dt>
          <dd>
            <span>{request.leaveType.name}</span>
            <span className="tc-mono">{request.leaveType.code}</span>
            {request.leaveType.kind !== 'leave' ? (
              <Tag tone="progress">{LEAVE_KIND_LABELS[request.leaveType.kind]}</Tag>
            ) : null}
            {!request.leaveType.isPaid ? <Tag tone="warn">Unpaid</Tag> : null}
          </dd>

          <dt>{request.requested ? 'Dates approved' : 'Dates'}</dt>
          <dd>
            <span>{formatLeaveRange(request.startDate, request.endDate)}</span>
            {request.halfDay !== 'none' ? <Tag>{HALF_DAY_LABELS[request.halfDay]}</Tag> : null}
          </dd>

          {request.requested ? (
            <>
              <dt>Asked for</dt>
              <dd>
                <span>{formatLeaveRange(request.requested.startDate, request.requested.endDate)}</span>
                {request.requested.halfDay !== 'none' ? (
                  <Tag>{HALF_DAY_LABELS[request.requested.halfDay]}</Tag>
                ) : null}
                <span className="tc-muted">{formatDays(request.requested.days)}</span>
              </dd>
            </>
          ) : null}

          {request.compOffEarnedOn ? (
            <>
              <dt>Earned by working</dt>
              <dd>
                <span>{formatLeaveRange(request.compOffEarnedOn, request.compOffEarnedOn)}</span>
                <span className="tc-muted">a weekly off or holiday, checked against attendance</span>
              </dd>
            </>
          ) : null}

          <dt>Working days</dt>
          <dd>{formatDays(request.days)}</dd>

          {request.paidDays !== null && request.unpaidDays !== null ? (
            <>
              <dt>Pay</dt>
              <dd>
                <span>{formatDays(request.paidDays)} paid from {request.leaveType.name}</span>
                {request.unpaidDays > 0 ? (
                  <Tag tone="warn">
                    {formatDays(request.unpaidDays)} loss of pay
                    {request.unpaidFrom ? `, from ${formatCalendarDate(request.unpaidFrom)}` : ''}
                  </Tag>
                ) : null}
              </dd>
            </>
          ) : null}

          <dt>Reason</dt>
          <dd>
            <span className="tc-prewrap">{request.reason}</span>
          </dd>

          <dt>Status</dt>
          <dd>
            <Tag tone={LEAVE_STATUS_TONE[request.status]}>{LEAVE_STATUS_LABELS[request.status]}</Tag>
          </dd>

          <dt>Applied</dt>
          <dd>{formatDateTime(request.createdAt)} IST</dd>

          {request.createdVia === 'on_behalf' ? (
            <>
              <dt>Added by</dt>
              <dd>
                <span>{request.createdByName || 'HR'}</span>
                <span className="tc-muted">for {request.employeeName}, on the admin portal</span>
              </dd>
            </>
          ) : null}

          {request.reviewedAt ? (
            <>
              <dt>{request.status === 'rejected' ? 'Rejected by' : 'Decided by'}</dt>
              <dd>
                <span>{request.reviewerName ?? 'Not recorded'}</span>
                {request.reviewerType === 'manager' ? <Tag>Team manager</Tag> : null}
                {request.reviewerType === 'admin' ? <Tag>Admin portal</Tag> : null}
                <span className="tc-muted">{formatDateTime(request.reviewedAt)} IST</span>
              </dd>
            </>
          ) : null}

          {request.reviewNote ? (
            <>
              <dt>Review note</dt>
              <dd>
                <span className="tc-prewrap">{request.reviewNote}</span>
              </dd>
            </>
          ) : null}

          {request.cancelledAt ? (
            <>
              <dt>Cancelled</dt>
              <dd>{formatDateTime(request.cancelledAt)} IST</dd>
            </>
          ) : null}
        </dl>

        <WorkflowProgress
          recordType="leave_request"
          recordId={request.id}
          refreshKey={progressKey}
          onView={setWorkflow}
          onUnauthorized={onUnauthorized}
        />

        {request.leaveType.kind === 'leave' ? (
          <section className="tc-dialog__section" aria-labelledby={`${uid}-balance`}>
            <h3 className="tc-dialog__section-title" id={`${uid}-balance`}>
              {accrual ? `${request.leaveType.name} balance` : `${request.leaveType.name} balance, ${year}`}
            </h3>
            {balance === null ? (
              <Loader inline size="sm" label="Loading the balance…" />
            ) : balance === 'none' ? (
              <p className="tc-dialog__note">The balance could not be shown for this type.</p>
            ) : !balance.tracked ? (
              <p className="tc-dialog__note">
                Not tracked — {request.leaveType.name} has no annual quota and no allocation for{' '}
                {request.employeeName}, so there is no balance to check against.{' '}
                {formatDays(balance.used)} used and {formatDays(balance.pending)} pending this year.
              </p>
            ) : (
              <>
                <div className="hrl-balance-strip">
                  <BalanceFigure label={accrual ? 'Credited' : 'Entitled'} value={balance.entitled} />
                  <BalanceFigure label="Used" value={balance.used} />
                  <BalanceFigure label="Pending" value={balance.pending} />
                  <BalanceFigure
                    label={accrual ? 'Balance' : 'Available'}
                    value={balance.available}
                    tone={balance.available !== null && balance.available < 0 ? 'bad' : undefined}
                  />
                </div>
                {leftAfterApproval !== null ? (
                  leftAfterApproval < 0 ? (
                    <p className="field__error" role="alert">
                      Approving this would go past the {request.leaveType.name.toLowerCase()}{' '}
                      entitlement by {formatDays(-leftAfterApproval)}, so it will be refused. Raise
                      the allocation on the Balances tab first, or reject it.
                    </p>
                  ) : (
                    <p className="tc-dialog__note">
                      After approving: {formatDays(leftAfterApproval)} left of{' '}
                      {formatDays(balance.entitled ?? 0)}, before any other pending requests.
                    </p>
                  )
                ) : null}
                {accrual && pending && step !== 'approve' ? (
                  <p className="tc-dialog__note">
                    Days past the balance are approved as unpaid (loss of pay). Approve to choose how
                    many are paid.
                  </p>
                ) : null}
              </>
            )}
          </section>
        ) : null}

        {pending && step === 'approve' ? (
          <section className="tc-dialog__section hrl-approve" aria-labelledby={`${uid}-approve`}>
            <h3 className="tc-dialog__section-title" id={`${uid}-approve`}>
              What to approve
            </h3>

            {stageOnly && workflow ? (
              <p className="tc-dialog__note">
                This approves stage {workflow.currentStageNo} of {workflow.stages.length}
                {nextStage
                  ? `; the request then waits for “${nextStage.name}”.`
                  : '; the others at this stage must approve as well before it is decided.'}{' '}
                Dates and paid days can be changed only by the approval that decides it.
              </p>
            ) : null}

            {stageOnly ? null : canChangeDates ? (
              <div className="tc-form__grid">
                <div className="field">
                  <label className="field__label" htmlFor={`${uid}-start`}>
                    First day
                  </label>
                  <input
                    id={`${uid}-start`}
                    className="input"
                    type="date"
                    value={startDate}
                    disabled={submitting}
                    onChange={(event) => setStartDate(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field__label" htmlFor={`${uid}-end`}>
                    Last day
                  </label>
                  <input
                    id={`${uid}-end`}
                    className="input"
                    type="date"
                    value={endDate}
                    min={startDate || undefined}
                    disabled={submitting}
                    onChange={(event) => setEndDate(event.target.value)}
                  />
                </div>
              </div>
            ) : (
              <p className="tc-dialog__note">Compensatory leave is approved for the day asked for, or rejected.</p>
            )}
            {datesChanged && !stageOnly ? (
              <p className="field__hint">
                Changed from {formatLeaveRange(request.startDate, request.endDate)}; the employee is told the
                dates approved.{' '}
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => {
                    setStartDate(request.startDate);
                    setEndDate(request.endDate);
                  }}
                  disabled={submitting}
                >
                  Use the dates asked for
                </button>
              </p>
            ) : null}

            {accrual && !stageOnly ? (
              <div className={`field hrl-quota-field${paidInvalid ? ' field--invalid' : ''}`}>
                <label className="field__label" htmlFor={`${uid}-paid`}>
                  Days paid from {request.leaveType.name}
                </label>
                <input
                  id={`${uid}-paid`}
                  className="input"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={preview?.maxPaidDays ?? undefined}
                  step={1}
                  value={paidDays}
                  placeholder={preview?.maxPaidDays !== null && preview ? String(preview.maxPaidDays) : ''}
                  disabled={submitting}
                  aria-describedby={`${uid}-paid-hint`}
                  onChange={(event) => setPaidDays(event.target.value)}
                />
                <p className={paidInvalid ? 'field__error' : 'field__hint'} id={`${uid}-paid-hint`}>
                  {paidInvalid
                    ? 'Use a whole number of days, 0 or more.'
                    : `Blank pays as many as the balance covers${
                        preview?.maxPaidDays !== null && preview ? ` (${formatDays(preview.maxPaidDays)})` : ''
                      }. The rest is loss of pay.`}
                </p>
              </div>
            ) : null}

            <div aria-live="polite">
              {previewing ? (
                <Loader inline size="sm" label="Working it out…" />
              ) : previewError ? (
                <p className="field__error" role="alert">
                  {previewError}
                </p>
              ) : preview ? (
                <>
                  <p className="hrl-approve__split">
                    <span>
                      <strong>{formatDays(preview.days)}</strong>{' '}
                      {formatLeaveRange(preview.startDate, preview.endDate)}
                    </span>
                    {preview.paidDays !== null && preview.unpaidDays !== null ? (
                      <>
                        <span>
                          <strong>{formatDayCount(preview.paidDays)}</strong> paid
                        </span>
                        <span>
                          <strong>{formatDayCount(preview.unpaidDays)}</strong> unpaid (loss of pay)
                        </span>
                        {preview.balance !== null ? (
                          <span>
                            Balance {formatDayCount(preview.balance)} →{' '}
                            <strong>{formatDayCount(Math.round((preview.balance - preview.paidDays) * 10) / 10)}</strong>
                          </span>
                        ) : null}
                      </>
                    ) : null}
                  </p>
                  {preview.excluded.length > 0 ? (
                    <p className="field__hint">
                      Not counted: {preview.excluded.map((entry) => formatCalendarDate(entry.date)).join(', ')} (weekly
                      offs, holidays or outside employment).
                    </p>
                  ) : null}
                  {preview.problems.length > 0 ? (
                    <ul className="field__error hrl-problems" role="alert">
                      {preview.problems.map((problem) => (
                        <li key={problem}>{problem}</li>
                      ))}
                    </ul>
                  ) : null}
                </>
              ) : null}
            </div>
          </section>
        ) : null}

        {pending && step !== 'view' ? (
          <div className={`field${confirmBlankReject && !trimmed ? ' field--invalid' : ''}`}>
            <label className="field__label" htmlFor={`${uid}-note`}>
              {step === 'reject' ? 'Reason for rejecting (recommended)' : 'Note to the employee (optional)'}
            </label>
            <textarea
              ref={noteRef}
              id={`${uid}-note`}
              className="textarea tc-textarea--short"
              maxLength={NOTE_MAX}
              value={note}
              disabled={submitting}
              placeholder={
                step === 'reject'
                  ? 'e.g. The team is short that week — could you move it to the week after?'
                  : 'e.g. Enjoy the break.'
              }
              aria-describedby={`${uid}-note-hint`}
              onChange={(event) => {
                setNote(event.target.value);
                setConfirmBlankReject(false);
              }}
            />
            <p className="field__hint" id={`${uid}-note-hint`} aria-live="polite">
              {confirmBlankReject && !trimmed
                ? `${request.employeeName} will see "Rejected" with no explanation. Add a reason, or press "Reject without a note".`
                : `Shown to ${request.employeeName} in the HR app. ${NOTE_MAX - note.length} characters left.`}
            </p>
          </div>
        ) : null}
      </div>

      <div className="tc-dialog__foot">
        {pending ? (
          step === 'view' ? (
            <>
              <button type="button" className="btn btn--ghost" onClick={onClose}>
                Close
              </button>
              <button type="button" className="btn btn--outline" onClick={() => setStep('reject')}>
                Reject…
              </button>
              <button type="button" className="btn btn--primary" onClick={() => setStep('approve')}>
                Approve…
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => {
                  setStep('view');
                  setConfirmBlankReject(false);
                  setError(null);
                }}
                disabled={submitting}
              >
                Back
              </button>
              {step === 'approve' ? (
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => void decide('approve')}
                  disabled={submitting || approvalBlocked}
                  aria-busy={submitting || undefined}
                >
                  {submitting ? <ButtonSpinner /> : null}
                  {approveLabel}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => void decide('reject')}
                  disabled={submitting}
                  aria-busy={submitting || undefined}
                >
                  {submitting ? <ButtonSpinner /> : null}
                  {confirmBlankReject && !trimmed ? 'Reject without a note' : 'Reject request'}
                </button>
              )}
            </>
          )
        ) : (
          <button type="button" className="btn btn--primary" onClick={onClose}>
            Close
          </button>
        )}
      </div>
    </HrDialog>
  );
}

function BalanceFigure({
  label,
  value,
  tone,
}: {
  label: string;
  value: number | null;
  tone?: 'bad';
}) {
  return (
    <div className="hrl-balance-strip__item" data-tone={tone}>
      <span className="hrl-balance-strip__value">{value === null ? '—' : formatDayCount(value)}</span>
      <span className="hrl-balance-strip__label">{label}</span>
    </div>
  );
}
