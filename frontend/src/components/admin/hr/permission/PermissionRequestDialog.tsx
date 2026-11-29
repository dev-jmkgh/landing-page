'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ButtonSpinner } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/telecalling';
import {
  PERMISSION_STATUS_LABELS,
  PERMISSION_STATUS_TONE,
  formatMinutes,
  permissionAdminApi,
  problemsOf,
  type PermissionRequest,
} from '@/lib/hrPermission';
import {
  approvesOnlyAStage,
  describePartialApproval,
  workflowRefusal,
  type WorkflowView,
} from '@/lib/hrWorkflow';
import { Tag } from '../../telecalling/shared';
import { HrDialog, writeFailure } from '../leave/shared';
import { ProblemList } from '../onbehalf/shared';
import { WorkflowProgress } from '../workflow/WorkflowProgress';
import { UsageSummary, slotText, usePermissionUsage } from './shared';

/**
 * One permission request: everything about it, the employee's month, and — while it is
 * pending, for an account that may decide — the decision.
 *
 * The same dialog serves "View", "Approve" and "Reject" from the queue, opened on the step
 * that was asked for, the way leave is decided. The month's allowance is in view, because
 * an approval is refused if the APPROVED minutes would pass it.
 *
 * A note is optional for both decisions, but a rejection without one asks once more: the
 * note is the only explanation the employee gets in the app.
 */

const NOTE_MAX = 500;

export type PermissionIntent = 'view' | 'approve' | 'reject';

export function PermissionRequestDialog({
  request,
  intent,
  canDecide,
  onClose,
  onDecided,
  onUnauthorized,
}: {
  request: PermissionRequest;
  intent: PermissionIntent;
  /** The account may approve and reject permission. */
  canDecide: boolean;
  onClose: () => void;
  onDecided: (decided: PermissionRequest, message: string) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const pending = request.status === 'pending';
  const decidable = pending && canDecide;
  const [step, setStep] = useState<PermissionIntent>(decidable ? intent : 'view');
  const [note, setNote] = useState('');
  const [confirmBlankReject, setConfirmBlankReject] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const noteRef = useRef<HTMLTextAreaElement | null>(null);

  /* The request's approval workflow: whether approving now passes only one stage of it. */
  const [workflow, setWorkflow] = useState<WorkflowView | null | undefined>(undefined);
  const [progressKey, setProgressKey] = useState(0);
  const stageOnly = pending && approvesOnlyAStage(workflow);

  const { usage, loading, error: usageError } = usePermissionUsage(
    request.userId,
    request.workDate.slice(0, 7),
    onUnauthorized,
  );

  useEffect(() => {
    if (step === 'reject') noteRef.current?.focus();
  }, [step]);

  const trimmed = note.trim();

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
    setProblems([]);

    try {
      let decided: PermissionRequest;
      if (decision === 'approve') {
        const result = await permissionAdminApi.approve(request.id, trimmed);
        decided = result.request;
        const outcome = result.workflow?.outcome;
        if (outcome === 'stage' || outcome === 'waiting') {
          // One stage passed; the request is still pending, waiting for the next approver.
          const next = await describePartialApproval('permission_request', request.id, outcome);
          onDecided(decided, `${request.employeeName}'s permission for ${slotText(request)}: ${next}`);
          return;
        }
      } else {
        decided = await permissionAdminApi.reject(request.id, trimmed);
      }
      onDecided(
        decided,
        decision === 'approve'
          ? `${request.employeeName}'s permission for ${slotText(request)} (${formatMinutes(
              request.minutes,
            )}) is approved. Those hours count as worked that day. They are told in the HR app.`
          : `${request.employeeName}'s permission for ${slotText(request)} was rejected. They are told in the HR app.`,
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
        'You can see permission requests, but not approve or reject them.',
        'That decision could not be saved.',
      );
      if (message === null) return;
      if (caught instanceof ApiError) {
        const listed = problemsOf(caught.details);
        setProblems(listed.length > 1 ? listed : []);
      }
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <HrDialog
      title={step === 'approve' ? 'Approve permission' : step === 'reject' ? 'Reject permission' : 'Permission request'}
      eyebrow={`Permission request #${request.id}`}
      sub={`${request.employeeName} · ${request.employeeCode}`}
      label={`Permission request from ${request.employeeName}`}
      onClose={onClose}
    >
      <div className="tc-dialog__body">
        {error ? (
          <FormAlert variant="error">
            {error}
            <ProblemList problems={problems} />
          </FormAlert>
        ) : null}

        <dl className="tc-facts">
          <dt>Employee</dt>
          <dd>
            <span>{request.employeeName}</span>
            <span className="tc-mono">{request.employeeCode}</span>
          </dd>

          <dt>When</dt>
          <dd>
            <span>{slotText(request)}</span>
            <Tag>{formatMinutes(request.minutes)}</Tag>
          </dd>

          <dt>Reason</dt>
          <dd>
            <span className="tc-prewrap">{request.reason}</span>
          </dd>

          <dt>Status</dt>
          <dd>
            <Tag tone={PERMISSION_STATUS_TONE[request.status]}>{PERMISSION_STATUS_LABELS[request.status]}</Tag>
          </dd>

          <dt>Asked</dt>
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
          recordType="permission_request"
          recordId={request.id}
          refreshKey={progressKey}
          onView={setWorkflow}
          onUnauthorized={onUnauthorized}
        />

        <section className="tc-dialog__section" aria-labelledby={`${uid}-usage`}>
          <h3 className="tc-dialog__section-title" id={`${uid}-usage`}>
            {request.employeeName}&apos;s permission this month
          </h3>
          <UsageSummary
            usage={usage}
            loading={loading}
            error={usageError}
            employeeName={request.employeeName}
            request={decidable ? { minutes: request.minutes, status: request.status } : null}
          />
        </section>

        {pending && !canDecide ? (
          <p className="tc-dialog__note">You can see this request, but deciding it needs the permission to approve.</p>
        ) : null}

        {decidable && step === 'approve' && stageOnly && workflow ? (
          <p className="tc-dialog__note">
            This approves stage {workflow.currentStageNo} of {workflow.stages.length}. The request stays pending until
            every stage is approved.
          </p>
        ) : null}

        {decidable && step !== 'view' ? (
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
                  ? 'e.g. The team is short that afternoon — could you take it on Thursday instead?'
                  : 'e.g. Fine — hope it goes well.'
              }
              aria-describedby={`${uid}-note-hint`}
              onChange={(event) => {
                setNote(event.target.value);
                setConfirmBlankReject(false);
              }}
            />
            <p className="field__hint" id={`${uid}-note-hint`} aria-live="polite">
              {confirmBlankReject && !trimmed
                ? `${request.employeeName} will see "Not approved" with no explanation. Add a reason, or press "Reject without a note".`
                : `Shown to ${request.employeeName} in the HR app. ${NOTE_MAX - note.length} characters left.`}
            </p>
          </div>
        ) : null}
      </div>

      <div className="tc-dialog__foot">
        {decidable ? (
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
                  setProblems([]);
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
                  disabled={submitting || (usage !== null && usage.limitMinutes <= 0)}
                  aria-busy={submitting || undefined}
                >
                  {submitting ? <ButtonSpinner /> : null}
                  {stageOnly ? 'Approve this stage' : `Approve ${formatMinutes(request.minutes)}`}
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
