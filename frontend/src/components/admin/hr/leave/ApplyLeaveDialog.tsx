'use client';

import { useEffect, useId, useState } from 'react';
import { ButtonSpinner, Loader } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { addDaysToIsoDate, isIsoDate } from '@/lib/telecalling';
import {
  HALF_DAY_LABELS,
  HALF_DAYS,
  LEAVE_KIND_LABELS,
  formatCalendarDate,
  formatCalendarDay,
  formatDays,
  formatLeaveRange,
  leaveAdminApi,
  type CompOffDay,
  type HalfDay,
  type HrEmployeeOption,
  type LeavePreview,
  type LeaveRequest,
  type LeaveType,
} from '@/lib/hrLeave';
import { newClientKey, problemsOf } from '@/lib/hrPermission';
import { ApproveNowField, ProblemList, onBehalfSearch, raisedNotice, type PanelNotice } from '../onbehalf/shared';
import { EmployeePicker } from './EmployeePicker';
import { HrDialog, isAbort, readFailure, writeFailure } from './shared';

/**
 * HR applying for leave — or work from home, field work, compensatory leave — FOR an
 * employee: somebody who rang in sick, say, or asked at the desk.
 *
 * The request is the employee's: it counts against their balance, it shows in their app,
 * and it records who added it. It waits for a decision like any request, unless the account
 * may also approve leave and ticks "Approve now".
 *
 * Every change is checked by the server as it settles — the same rules the application
 * runs — so the working days and every reason it would be refused are on screen before
 * the click.
 */

const PREVIEW_DELAY_MS = 300;
const REASON_MAX = 500;

type FieldKey = 'userId' | 'leaveTypeId' | 'startDate' | 'endDate' | 'halfDay' | 'reason' | 'compOffEarnedOn';

export function ApplyLeaveDialog({
  types,
  canApprove,
  onClose,
  onApplied,
  onUnauthorized,
}: {
  /** The active leave types, in their display order. */
  types: LeaveType[];
  /** The account may approve leave: offer "Approve now". */
  canApprove: boolean;
  onClose: () => void;
  onApplied: (request: LeaveRequest, notice: PanelNotice) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;

  /* One key per opening of the dialog: a retry after a lost answer is the same request. */
  const [clientKey] = useState(newClientKey);

  const [employee, setEmployee] = useState<HrEmployeeOption | null>(null);
  const [typeId, setTypeId] = useState<number | ''>('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [halfDay, setHalfDay] = useState<HalfDay>('none');
  const [earnedOn, setEarnedOn] = useState('');
  const [reason, setReason] = useState('');
  const [approveNow, setApproveNow] = useState(false);
  const [note, setNote] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldKey, string>>>({});

  const type = types.find((item) => item.id === typeId) ?? null;
  const compOff = type?.isCompOff ?? false;
  /* Compensatory leave is one whole day: the last day is the first. */
  const lastDay = compOff ? startDate : endDate;
  const halfDayAllowed = Boolean(type?.allowHalfDay) && !compOff && startDate !== '' && startDate === lastDay;
  const effectiveHalfDay: HalfDay = halfDayAllowed ? halfDay : 'none';

  const clearField = (key: FieldKey) => setFieldErrors((errors) => ({ ...errors, [key]: undefined }));

  /* ---------------------------------------------------- compensatory days */

  const [compOffDays, setCompOffDays] = useState<{ userId: number; items: CompOffDay[]; validityDays: number } | null>(
    null,
  );
  const [compOffError, setCompOffError] = useState<string | null>(null);
  const userId = employee?.id ?? null;

  useEffect(() => {
    if (!compOff || userId === null) return undefined;
    const controller = new AbortController();
    setCompOffError(null);
    leaveAdminApi
      .compOffDays(userId, controller.signal)
      .then((result) => setCompOffDays({ userId, items: result.items, validityDays: result.validityDays }))
      .catch((caught: unknown) => {
        if (isAbort(caught)) return;
        const message = readFailure(caught, onUnauthorized, 'Could not load the days worked.');
        if (message !== null) setCompOffError(message);
      });
    return () => controller.abort();
  }, [compOff, userId, onUnauthorized]);

  const freeDays = compOffDays && compOffDays.userId === userId ? compOffDays.items : null;
  const chosenDay = freeDays?.find((day) => day.date === earnedOn) ?? null;

  /* ----------------------------------------------------------- preview */

  const [preview, setPreview] = useState<LeavePreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const draftKey =
    userId !== null &&
    type !== null &&
    isIsoDate(startDate) &&
    isIsoDate(lastDay) &&
    lastDay >= startDate &&
    (!compOff || isIsoDate(earnedOn))
      ? JSON.stringify({
          userId,
          leaveTypeId: type.id,
          startDate,
          endDate: lastDay,
          halfDay: effectiveHalfDay,
          compOffEarnedOn: compOff ? earnedOn : undefined,
        })
      : null;
  const draftReady = draftKey !== null;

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
      leaveAdminApi
        .previewForEmployee(JSON.parse(draftKey) as Parameters<typeof leaveAdminApi.previewForEmployee>[0], controller.signal)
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
              'You cannot apply for leave for employees.',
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
    if (!employee) errors.userId = 'Choose who the leave is for.';
    if (!type) errors.leaveTypeId = 'Choose the type of leave.';
    if (compOff && !isIsoDate(earnedOn)) errors.compOffEarnedOn = 'Choose the day they worked.';
    if (!isIsoDate(startDate)) errors.startDate = compOff ? 'Choose the day off.' : 'Choose the first day.';
    if (!compOff && !isIsoDate(endDate)) errors.endDate = 'Choose the last day.';
    else if (!compOff && isIsoDate(startDate) && endDate < startDate) errors.endDate = 'The last day is before the first.';
    if (cleanReason.length < 3) errors.reason = 'Say briefly why (at least 3 characters).';
    else if (cleanReason.length > REASON_MAX) errors.reason = `Keep the reason to ${REASON_MAX} characters or fewer.`;
    if (note.trim().length > 500) {
      setError('Keep the note to 500 characters or fewer.');
      return;
    }

    if (Object.keys(errors).length > 0 || !employee || !type) {
      setFieldErrors(errors);
      setError('Check the highlighted fields.');
      return;
    }

    setSubmitting(true);
    setError(null);
    setProblems([]);
    setFieldErrors({});

    try {
      const result = await leaveAdminApi.applyForEmployee({
        userId: employee.id,
        leaveTypeId: type.id,
        startDate,
        endDate: lastDay,
        halfDay: effectiveHalfDay,
        reason: cleanReason,
        clientKey,
        ...(compOff ? { compOffEarnedOn: earnedOn } : {}),
        approveNow: canApprove && approveNow,
        ...(canApprove && approveNow && note.trim() ? { note: note.trim() } : {}),
      });
      const request = result.request;
      const unpaid =
        request.status === 'approved' && request.unpaidDays && request.unpaidDays > 0
          ? `${formatDays(request.unpaidDays)} ${request.unpaidDays === 1 ? 'is' : 'are'} unpaid (loss of pay).`
          : undefined;
      onApplied(
        request,
        raisedNotice({
          what: `${request.leaveType.name} (${formatLeaveRange(request.startDate, request.endDate)})`,
          employeeName: request.employeeName,
          approved: request.status === 'approved',
          approvalError: result.approvalError,
          deduplicated: result.deduplicated,
          extra: unpaid,
        }),
      );
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        approveNow
          ? 'You can apply for leave for an employee, but not approve it. Untick "Approve now" and try again.'
          : 'You cannot apply for leave for employees.',
        'The leave could not be added.',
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

  const blocked = previewing || (preview !== null && (preview.problems.length > 0 || preview.days === 0));
  const kindLabel = type && type.kind !== 'leave' ? LEAVE_KIND_LABELS[type.kind].toLowerCase() : 'leave';

  return (
    <HrDialog
      title="Apply for leave for an employee"
      eyebrow="Leave"
      sub="It is theirs: it shows in their HR app, counts against their balance, and records that you added it."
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
              setEarnedOn('');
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
                <div className={`field${fieldErrors.leaveTypeId ? ' field--invalid' : ''}`}>
                  <label className="field__label" htmlFor={id('type')}>
                    Type
                    <span className="field__required" aria-hidden="true">
                      *
                    </span>
                  </label>
                  <select
                    id={id('type')}
                    className="select"
                    value={typeId === '' ? '' : String(typeId)}
                    disabled={submitting}
                    aria-invalid={fieldErrors.leaveTypeId ? true : undefined}
                    onChange={(event) => {
                      setTypeId(event.target.value === '' ? '' : Number(event.target.value));
                      setEarnedOn('');
                      setHalfDay('none');
                      clearField('leaveTypeId');
                    }}
                  >
                    <option value="">Choose a type…</option>
                    {types.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                        {item.kind !== 'leave' ? ` (${LEAVE_KIND_LABELS[item.kind]})` : ''}
                        {!item.isPaid ? ' (unpaid)' : ''}
                      </option>
                    ))}
                  </select>
                  {errorLine('leaveTypeId')}
                </div>

                {compOff ? (
                  <div className={`field${fieldErrors.compOffEarnedOn ? ' field--invalid' : ''}`}>
                    <label className="field__label" htmlFor={id('earned')}>
                      Day they worked
                      <span className="field__required" aria-hidden="true">
                        *
                      </span>
                    </label>
                    {freeDays === null && !compOffError ? (
                      <Loader inline size="sm" label="Loading the days worked…" />
                    ) : (
                      <select
                        id={id('earned')}
                        className="select"
                        value={earnedOn}
                        disabled={submitting || !freeDays || freeDays.length === 0}
                        aria-invalid={fieldErrors.compOffEarnedOn ? true : undefined}
                        onChange={(event) => {
                          setEarnedOn(event.target.value);
                          clearField('compOffEarnedOn');
                          // The day off must come after the day worked.
                          if (startDate && startDate <= event.target.value) setStartDate('');
                        }}
                      >
                        <option value="">
                          {freeDays && freeDays.length === 0 ? 'No days to use' : 'Choose the day worked…'}
                        </option>
                        {(freeDays ?? []).map((day) => (
                          <option key={day.date} value={day.date}>
                            {formatCalendarDay(day.date)} · {day.holidayName ?? 'weekly off'}
                          </option>
                        ))}
                      </select>
                    )}
                    {compOffError ? (
                      <p className="field__error">{compOffError}</p>
                    ) : fieldErrors.compOffEarnedOn ? (
                      errorLine('compOffEarnedOn')
                    ) : (
                      <p className="field__hint">
                        {freeDays && freeDays.length === 0
                          ? `${employee.name} has no worked weekly off or holiday left to take a day off for.`
                          : chosenDay
                            ? `Take it by ${formatCalendarDate(chosenDay.useBy)}.`
                            : 'A weekly off or holiday they worked in full, not yet used.'}
                      </p>
                    )}
                  </div>
                ) : null}
              </div>

              <div className="tc-form__grid">
                <div className={`field${fieldErrors.startDate ? ' field--invalid' : ''}`}>
                  <label className="field__label" htmlFor={id('start')}>
                    {compOff ? 'Day off' : 'First day'}
                    <span className="field__required" aria-hidden="true">
                      *
                    </span>
                  </label>
                  <input
                    id={id('start')}
                    className="input"
                    type="date"
                    value={startDate}
                    min={compOff && isIsoDate(earnedOn) ? addDaysToIsoDate(earnedOn, 1) : undefined}
                    max={compOff && chosenDay ? chosenDay.useBy : undefined}
                    disabled={submitting || (compOff && !isIsoDate(earnedOn))}
                    aria-invalid={fieldErrors.startDate ? true : undefined}
                    onChange={(event) => {
                      const next = event.target.value;
                      setStartDate(next);
                      clearField('startDate');
                      // A blank or earlier last day follows the first.
                      if (isIsoDate(next) && (!isIsoDate(endDate) || endDate < next)) setEndDate(next);
                    }}
                  />
                  {errorLine('startDate')}
                </div>

                {!compOff ? (
                  <div className={`field${fieldErrors.endDate ? ' field--invalid' : ''}`}>
                    <label className="field__label" htmlFor={id('end')}>
                      Last day
                      <span className="field__required" aria-hidden="true">
                        *
                      </span>
                    </label>
                    <input
                      id={id('end')}
                      className="input"
                      type="date"
                      value={endDate}
                      min={startDate || undefined}
                      disabled={submitting}
                      aria-invalid={fieldErrors.endDate ? true : undefined}
                      onChange={(event) => {
                        setEndDate(event.target.value);
                        clearField('endDate');
                      }}
                    />
                    {errorLine('endDate')}
                  </div>
                ) : null}

                {halfDayAllowed ? (
                  <div className={`field${fieldErrors.halfDay ? ' field--invalid' : ''}`}>
                    <label className="field__label" htmlFor={id('half')}>
                      Part of the day
                    </label>
                    <select
                      id={id('half')}
                      className="select"
                      value={halfDay}
                      disabled={submitting}
                      onChange={(event) => {
                        setHalfDay(event.target.value as HalfDay);
                        clearField('halfDay');
                      }}
                    >
                      {HALF_DAYS.map((value) => (
                        <option key={value} value={value}>
                          {HALF_DAY_LABELS[value]}
                        </option>
                      ))}
                    </select>
                    {errorLine('halfDay')}
                  </div>
                ) : null}
              </div>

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
                  placeholder="e.g. Called in sick this morning."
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

              <div className="hrl-preview" aria-live="polite">
                {!draftReady ? (
                  <p className="tc-dialog__note" style={{ margin: 0 }}>
                    Choose the type and the dates to see how many working days it takes.
                  </p>
                ) : previewing ? (
                  <Loader inline size="sm" label="Checking…" />
                ) : previewError ? (
                  <p className="field__error" role="alert">
                    {previewError}
                  </p>
                ) : preview ? (
                  <>
                    {preview.problems.length === 0 && preview.days > 0 ? (
                      <span className="hrl-preview__ok">
                        <Icon name="check" size={15} />
                        {formatDays(preview.days)} of {kindLabel}, {formatLeaveRange(startDate, lastDay)}
                      </span>
                    ) : preview.problems.length === 0 ? (
                      <p className="field__error" role="alert">
                        Those dates hold no working day for {employee.name}, so there is nothing to apply for.
                      </p>
                    ) : null}
                    {preview.excluded.length > 0 ? (
                      <span className="field__hint">
                        Not counted: {preview.excluded.map((entry) => formatCalendarDate(entry.date)).join(', ')}{' '}
                        (weekly offs, holidays or outside employment).
                      </span>
                    ) : null}
                    <ProblemList problems={preview.problems} />
                  </>
                ) : null}
              </div>

              {canApprove ? (
                <ApproveNowField
                  checked={approveNow}
                  onCheckedChange={setApproveNow}
                  note={note}
                  onNoteChange={setNote}
                  disabled={submitting}
                  hint={
                    type?.monthlyAccrual
                      ? `Approved as soon as it is added. Days past ${employee.name}'s ${type.name} balance are approved as unpaid (loss of pay).`
                      : 'Approved as soon as it is added, for the dates above.'
                  }
                  notePlaceholder="e.g. Get well soon."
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
            {canApprove && approveNow ? 'Add and approve' : 'Add leave'}
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
