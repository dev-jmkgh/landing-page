'use client';

import { useId, useState } from 'react';
import { ButtonSpinner } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { daysAgoIso, formatDate, isIsoDate, todayIso } from '@/lib/telecalling';
import { attendanceAdminApi, type Regularisation } from '@/lib/hr';
import type { HrEmployeeOption } from '@/lib/hrLeave';
import { EmployeePicker } from '../leave/EmployeePicker';
import { HrDialog, writeFailure } from '../leave/shared';
import { ApproveNowField, onBehalfSearch, raisedNotice, type PanelNotice } from '../onbehalf/shared';

/**
 * HR raising an attendance correction FOR an employee — a punch they missed and reported
 * by phone, say.
 *
 * It is the employee's request, decided like one they raised themselves: it waits in the
 * queue unless the account may also decide corrections and ticks "Approve now", which
 * writes the attendance for that day at once.
 *
 * The same limits as the app: today or up to 30 days back, one open correction per day,
 * and a check-in, a check-out or both, on the company's clock.
 */

const MAX_BACKDATE_DAYS = 30;
const REASON_MAX = 500;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

type FieldKey = 'userId' | 'workDate' | 'checkInAt' | 'checkOutAt' | 'reason';

export function RaiseCorrectionDialog({
  canApprove,
  onClose,
  onRaised,
  onUnauthorized,
}: {
  /** The account may decide corrections: offer "Approve now". */
  canApprove: boolean;
  onClose: () => void;
  onRaised: (request: Regularisation | null, notice: PanelNotice) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const [today] = useState(todayIso);
  const [earliest] = useState(() => daysAgoIso(MAX_BACKDATE_DAYS));

  const [employee, setEmployee] = useState<HrEmployeeOption | null>(null);
  const [workDate, setWorkDate] = useState('');
  const [checkIn, setCheckIn] = useState('');
  const [checkOut, setCheckOut] = useState('');
  const [reason, setReason] = useState('');
  const [approveNow, setApproveNow] = useState(false);
  const [note, setNote] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldKey, string>>>({});

  const clearField = (key: FieldKey) => setFieldErrors((errors) => ({ ...errors, [key]: undefined }));

  const submit = async () => {
    const errors: Partial<Record<FieldKey, string>> = {};
    const cleanReason = reason.trim();
    if (!employee) errors.userId = 'Choose whose attendance to correct.';
    if (!isIsoDate(workDate)) errors.workDate = 'Choose the day.';
    else if (workDate > today) errors.workDate = 'A correction can only be for today or an earlier day.';
    else if (workDate < earliest) errors.workDate = `A correction can reach at most ${MAX_BACKDATE_DAYS} days back.`;
    if (!checkIn && !checkOut) errors.checkInAt = 'Give a check-in time, a check-out time, or both.';
    if (checkIn && !TIME_PATTERN.test(checkIn)) errors.checkInAt = 'Enter the time as HH:MM.';
    if (checkOut && !TIME_PATTERN.test(checkOut)) errors.checkOutAt = 'Enter the time as HH:MM.';
    if (checkIn && checkOut && TIME_PATTERN.test(checkIn) && TIME_PATTERN.test(checkOut) && checkOut <= checkIn) {
      errors.checkOutAt = 'The check-out must be after the check-in.';
    }
    if (cleanReason.length < 5) errors.reason = 'Say why this needs correcting (at least 5 characters).';
    else if (cleanReason.length > REASON_MAX) errors.reason = `Keep it to ${REASON_MAX} characters or fewer.`;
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
    setFieldErrors({});

    try {
      const result = await attendanceAdminApi.raiseRegularisation({
        userId: employee.id,
        workDate,
        checkInAt: checkIn || null,
        checkOutAt: checkOut || null,
        reason: cleanReason,
        approveNow: canApprove && approveNow,
        ...(canApprove && approveNow && note.trim() ? { note: note.trim() } : {}),
      });
      onRaised(
        result.request,
        raisedNotice({
          what: `An attendance correction (${formatDate(workDate)})`,
          employeeName: result.request?.employeeName ?? employee.name,
          approved: result.request?.status === 'approved',
          approvalError: result.approvalError,
          deduplicated: false,
          extra: result.request?.status === 'approved' ? 'The attendance for that day is written.' : undefined,
        }),
      );
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        approveNow
          ? 'You can raise a correction for an employee, but not approve it. Untick "Approve now" and try again.'
          : 'You cannot raise corrections for employees.',
        'The correction could not be raised.',
      );
      if (message === null) return;
      if (caught instanceof ApiError) setFieldErrors(caught.fieldErrors as Partial<Record<FieldKey, string>>);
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

  return (
    <HrDialog
      title="Raise a correction for an employee"
      eyebrow="Attendance corrections"
      sub="It is theirs: it shows in their HR app and records that you raised it."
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
          {error ? <FormAlert variant="error">{error}</FormAlert> : null}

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
                    min={earliest}
                    max={today}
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
                    <p className="field__hint">Today or up to {MAX_BACKDATE_DAYS} days back.</p>
                  )}
                </div>

                <div className={`field${fieldErrors.checkInAt ? ' field--invalid' : ''}`}>
                  <label className="field__label" htmlFor={id('in')}>
                    Check-in
                  </label>
                  <input
                    id={id('in')}
                    className="input"
                    type="time"
                    value={checkIn}
                    disabled={submitting}
                    aria-invalid={fieldErrors.checkInAt ? true : undefined}
                    onChange={(event) => {
                      setCheckIn(event.target.value);
                      clearField('checkInAt');
                    }}
                  />
                  {errorLine('checkInAt')}
                </div>

                <div className={`field${fieldErrors.checkOutAt ? ' field--invalid' : ''}`}>
                  <label className="field__label" htmlFor={id('out')}>
                    Check-out
                  </label>
                  <input
                    id={id('out')}
                    className="input"
                    type="time"
                    value={checkOut}
                    disabled={submitting}
                    aria-invalid={fieldErrors.checkOutAt ? true : undefined}
                    onChange={(event) => {
                      setCheckOut(event.target.value);
                      clearField('checkOutAt');
                    }}
                  />
                  {errorLine('checkOutAt')}
                </div>
              </div>
              <p className="field__hint" style={{ marginTop: 0 }}>
                Times are India time (IST). Give the check-in, the check-out, or both.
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
                  placeholder="e.g. Phone battery died; arrived at 09:10, confirmed by the team lead."
                  aria-invalid={fieldErrors.reason ? true : undefined}
                  onChange={(event) => {
                    setReason(event.target.value);
                    clearField('reason');
                  }}
                />
                {fieldErrors.reason ? (
                  errorLine('reason')
                ) : (
                  <p className="field__hint">Shown to {employee.name} in the HR app, and kept with the day.</p>
                )}
              </div>

              {canApprove ? (
                <ApproveNowField
                  checked={approveNow}
                  onCheckedChange={setApproveNow}
                  note={note}
                  onNoteChange={setNote}
                  disabled={submitting}
                  hint="Approved as soon as it is raised: the attendance for that day is written with these times."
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
            disabled={submitting || !employee}
            aria-busy={submitting || undefined}
          >
            {submitting ? <ButtonSpinner /> : null}
            {canApprove && approveNow ? 'Raise and approve' : 'Raise correction'}
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
