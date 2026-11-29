'use client';

import { useEffect, useId, useState } from 'react';
import { ButtonSpinner, Loader } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { addDaysToIsoDate, isIsoDate, todayIso } from '@/lib/telecalling';
import { formatCalendarDay, type HrEmployeeOption } from '@/lib/hrLeave';
import {
  PERMISSION_RULES,
  formatMinutes,
  minutesBetween,
  newClientKey,
  permissionAdminApi,
  problemsOf,
  type PermissionPreview,
  type PermissionRequest,
} from '@/lib/hrPermission';
import { EmployeePicker } from '../leave/EmployeePicker';
import { HrDialog, isAbort, writeFailure } from '../leave/shared';
import { ApproveNowField, ProblemList, onBehalfSearch, raisedNotice, type PanelNotice } from '../onbehalf/shared';
import { UsageSummary, slotText, usePermissionUsage } from './shared';

/**
 * HR asking for permission — a few hours off within a working day — FOR an employee.
 *
 * It is the employee's: it counts against their monthly allowance, it shows in their app,
 * and it records who added it. It waits for a decision unless the account may also approve
 * permission and ticks "Approve now".
 *
 * The month's allowance is shown as soon as the day is chosen, and every change is checked
 * by the server as it settles, so whether it would be accepted — and why not — is on screen
 * before the click.
 */

const PREVIEW_DELAY_MS = 300;
const REASON_MAX = 500;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

type FieldKey = 'userId' | 'workDate' | 'startTime' | 'endTime' | 'reason';

export function ApplyPermissionDialog({
  canApprove,
  onClose,
  onApplied,
  onUnauthorized,
}: {
  /** The account may approve permission: offer "Approve now". */
  canApprove: boolean;
  onClose: () => void;
  onApplied: (request: PermissionRequest, notice: PanelNotice) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const [clientKey] = useState(newClientKey);
  const [today] = useState(todayIso);

  const [employee, setEmployee] = useState<HrEmployeeOption | null>(null);
  const [workDate, setWorkDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [reason, setReason] = useState('');
  const [approveNow, setApproveNow] = useState(false);
  const [note, setNote] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldKey, string>>>({});

  const clearField = (key: FieldKey) => setFieldErrors((errors) => ({ ...errors, [key]: undefined }));

  const userId = employee?.id ?? null;
  const month = isIsoDate(workDate) ? workDate.slice(0, 7) : today.slice(0, 7);
  const { usage, loading: usageLoading, error: usageError } = usePermissionUsage(userId, month, onUnauthorized);

  const span = minutesBetween(startTime, endTime);

  /* ----------------------------------------------------------- preview */

  const [preview, setPreview] = useState<PermissionPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const draftKey =
    userId !== null && isIsoDate(workDate) && TIME_PATTERN.test(startTime) && TIME_PATTERN.test(endTime)
      ? JSON.stringify({ userId, workDate, startTime, endTime })
      : null;

  useEffect(() => {
    if (draftKey === null) {
      setPreview(null);
      setPreviewError(null);
      setPreviewing(false);
      return undefined;
    }
    const controller = new AbortController();
    setPreviewing(true);
    const timer = window.setTimeout(() => {
      permissionAdminApi
        .preview(
          JSON.parse(draftKey) as { userId: number; workDate: string; startTime: string; endTime: string },
          controller.signal,
        )
        .then((result) => {
          setPreview(result);
          setPreviewError(null);
        })
        .catch((caught: unknown) => {
          if (isAbort(caught)) return;
          setPreview(null);
          setPreviewError(
            writeFailure(
              caught,
              onUnauthorized,
              'You cannot ask for permission for employees.',
              'Could not check the request.',
            ),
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
  }, [draftKey, onUnauthorized]);

  /* ------------------------------------------------------------ submit */

  const submit = async () => {
    const errors: Partial<Record<FieldKey, string>> = {};
    const cleanReason = reason.trim();
    if (!employee) errors.userId = 'Choose who the permission is for.';
    if (!isIsoDate(workDate)) errors.workDate = 'Choose the day.';
    if (!TIME_PATTERN.test(startTime)) errors.startTime = 'Enter the start time.';
    if (!TIME_PATTERN.test(endTime)) errors.endTime = 'Enter the end time.';
    else if (span !== null && span <= 0) errors.endTime = 'The end time must be after the start time.';
    else if (span !== null && span < PERMISSION_RULES.minMinutes) {
      errors.endTime = `A permission is at least ${PERMISSION_RULES.minMinutes} minutes.`;
    }
    if (cleanReason.length < 3) errors.reason = 'Say briefly why (at least 3 characters).';
    else if (cleanReason.length > REASON_MAX) errors.reason = `Keep the reason to ${REASON_MAX} characters or fewer.`;
    if (note.trim().length > 500) {
      setError('Keep the note to 500 characters or fewer.');
      return;
    }

    if (Object.keys(errors).length > 0 || !employee) {
      setFieldErrors(errors);
      setError('Check the highlighted fields.');
      return;
    }

    setSubmitting(true);
    setError(null);
    setProblems([]);
    setFieldErrors({});

    try {
      const result = await permissionAdminApi.create({
        userId: employee.id,
        workDate,
        startTime,
        endTime,
        reason: cleanReason,
        clientKey,
        approveNow: canApprove && approveNow,
        ...(canApprove && approveNow && note.trim() ? { note: note.trim() } : {}),
      });
      const request = result.request;
      onApplied(
        request,
        raisedNotice({
          what: `Permission (${slotText(request)}, ${formatMinutes(request.minutes)})`,
          employeeName: request.employeeName,
          approved: request.status === 'approved',
          approvalError: result.approvalError,
          deduplicated: result.deduplicated,
          extra: request.status === 'approved' ? 'Those hours count as worked that day.' : undefined,
        }),
      );
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        approveNow
          ? 'You can ask for permission for an employee, but not approve it. Untick "Approve now" and try again.'
          : 'You cannot ask for permission for employees.',
        'The permission could not be added.',
      );
      if (message === null) return;
      if (caught instanceof ApiError) {
        setFieldErrors(caught.fieldErrors as Partial<Record<FieldKey, string>>);
        const listed = problemsOf(caught.details);
        setProblems(listed.length > 1 ? listed : []);
      }
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const errorLine = (key: FieldKey) =>
    fieldErrors[key] ? (
      <p className="field__error" id={id(`${key}-error`)}>
        <Icon name="alert" size={14} />
        {fieldErrors[key]}
      </p>
    ) : null;

  const blocked = previewing || (preview !== null && preview.problems.length > 0);

  return (
    <HrDialog
      title="Apply for permission for an employee"
      eyebrow="Permission"
      sub="A few hours off within a working day. It is theirs: it shows in their HR app and records that you added it."
      onClose={onClose}
      wide
    >
      <form
        className="hrl-dialog-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="tc-dialog__body">
          {error ? (
            <FormAlert variant="error">
              {error}
              <ProblemList problems={problems} />
            </FormAlert>
          ) : null}

          <EmployeePicker
            label="Employee"
            value={employee}
            onChange={(next) => {
              setEmployee(next);
              clearField('userId');
            }}
            onUnauthorized={onUnauthorized}
            error={fieldErrors.userId ?? null}
            disabled={submitting}
            search={onBehalfSearch}
            browse
            inline
            autoFocus
          />

          {employee ? (
            <>
              <div className="tc-form__grid">
                <div className={`field${fieldErrors.workDate ? ' field--invalid' : ''}`}>
                  <label className="field__label" htmlFor={id('day')}>
                    Day
                    <span className="field__required" aria-hidden="true">
                      *
                    </span>
                  </label>
                  <input
                    id={id('day')}
                    className="input"
                    type="date"
                    value={workDate}
                    min={addDaysToIsoDate(today, -PERMISSION_RULES.maxBackdateDays)}
                    max={addDaysToIsoDate(today, PERMISSION_RULES.maxAheadDays)}
                    disabled={submitting}
                    aria-invalid={fieldErrors.workDate ? true : undefined}
                    onChange={(event) => {
                      setWorkDate(event.target.value);
                      clearField('workDate');
                    }}
                  />
                  {fieldErrors.workDate ? (
                    errorLine('workDate')
                  ) : (
                    <p className="field__hint">
                      {isIsoDate(workDate)
                        ? formatCalendarDay(workDate)
                        : `A working day, up to ${PERMISSION_RULES.maxBackdateDays} days back or ${PERMISSION_RULES.maxAheadDays} ahead.`}
                    </p>
                  )}
                </div>

                <div className={`field${fieldErrors.startTime ? ' field--invalid' : ''}`}>
                  <label className="field__label" htmlFor={id('from')}>
                    From
                    <span className="field__required" aria-hidden="true">
                      *
                    </span>
                  </label>
                  <input
                    id={id('from')}
                    className="input"
                    type="time"
                    value={startTime}
                    disabled={submitting}
                    aria-invalid={fieldErrors.startTime ? true : undefined}
                    onChange={(event) => {
                      setStartTime(event.target.value);
                      clearField('startTime');
                    }}
                  />
                  {errorLine('startTime')}
                </div>

                <div className={`field${fieldErrors.endTime ? ' field--invalid' : ''}`}>
                  <label className="field__label" htmlFor={id('to')}>
                    To
                    <span className="field__required" aria-hidden="true">
                      *
                    </span>
                  </label>
                  <input
                    id={id('to')}
                    className="input"
                    type="time"
                    value={endTime}
                    disabled={submitting}
                    aria-invalid={fieldErrors.endTime ? true : undefined}
                    onChange={(event) => {
                      setEndTime(event.target.value);
                      clearField('endTime');
                    }}
                  />
                  {fieldErrors.endTime ? (
                    errorLine('endTime')
                  ) : span !== null && span > 0 ? (
                    <p className="field__hint">{formatMinutes(span)}</p>
                  ) : null}
                </div>
              </div>
              <p className="field__hint" style={{ marginTop: 0 }}>
                Times are India time (IST). At least {PERMISSION_RULES.minMinutes} minutes. A permission that starts
                at the beginning of the shift also excuses arriving late until it ends.
              </p>

              <div className={`field${fieldErrors.reason ? ' field--invalid' : ''}`}>
                <label className="field__label" htmlFor={id('reason')}>
                  Reason
                  <span className="field__required" aria-hidden="true">
                    *
                  </span>
                </label>
                <textarea
                  id={id('reason')}
                  className="textarea tc-textarea--short"
                  maxLength={REASON_MAX}
                  value={reason}
                  disabled={submitting}
                  placeholder="e.g. Bank appointment in the morning."
                  aria-invalid={fieldErrors.reason ? true : undefined}
                  onChange={(event) => {
                    setReason(event.target.value);
                    clearField('reason');
                  }}
                />
                {fieldErrors.reason ? (
                  errorLine('reason')
                ) : (
                  <p className="field__hint">Shown to {employee.name} in the HR app as the reason.</p>
                )}
              </div>

              <section className="tc-dialog__section" aria-labelledby={id('usage')}>
                <h3 className="tc-dialog__section-title" id={id('usage')}>
                  {employee.name}&apos;s permission that month
                </h3>
                <UsageSummary
                  usage={usage}
                  loading={usageLoading}
                  error={usageError}
                  employeeName={employee.name}
                  request={span !== null && span > 0 ? { minutes: span, status: 'draft' } : null}
                />
              </section>

              <div className="hrl-preview" aria-live="polite">
                {draftKey === null ? null : previewing ? (
                  <Loader inline size="sm" label="Checking…" />
                ) : previewError ? (
                  <p className="field__error" role="alert">
                    {previewError}
                  </p>
                ) : preview ? (
                  preview.problems.length === 0 ? (
                    <span className="hrl-preview__ok">
                      <Icon name="check" size={15} />
                      {formatMinutes(preview.minutes)} on {formatCalendarDay(workDate)} would be accepted
                    </span>
                  ) : (
                    <ProblemList problems={preview.problems} />
                  )
                ) : null}
              </div>

              {canApprove ? (
                <ApproveNowField
                  checked={approveNow}
                  onCheckedChange={setApproveNow}
                  note={note}
                  onNoteChange={setNote}
                  disabled={submitting}
                  hint="Approved as soon as it is added. The hours count as worked that day, so it is not marked as a half day or absent for them."
                />
              ) : null}
            </>
          ) : (
            <p className="tc-dialog__note">Choose the employee first. Only approved accounts are listed.</p>
          )}
        </div>

        <div className="tc-dialog__foot">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn--primary"
            disabled={submitting || !employee || blocked}
            aria-busy={submitting || undefined}
          >
            {submitting ? <ButtonSpinner /> : null}
            {canApprove && approveNow ? 'Add and approve' : 'Add permission'}
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
