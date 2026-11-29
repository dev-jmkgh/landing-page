'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ButtonSpinner, Loader, LoaderBlock } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { formatCalendarDay, formatDays, HALF_DAY_LABELS, LEAVE_KIND_LABELS } from '@/lib/hrLeave';
import { problemsOf } from '@/lib/hrPermission';
import { addDaysToIsoDate, isIsoDate, todayIso } from '@/lib/telecalling';
import {
  selfServiceApi,
  type HalfDay,
  type LeaveDraft,
  type LeavePreview,
  type LeaveRequest,
  type LeaveType,
} from '@/lib/selfService';
import { HrDialog, LoadError, isAbort, readFailure, useAttemptKey, useLoad } from './shared';

/**
 * Applying for leave, work from home or field work.
 *
 * Every change is checked by the server as it settles — the working days it would cost,
 * the dates that cost nothing, and every reason it would be refused — so the answer is on
 * screen before the request is sent. Compensatory leave names the day worked first.
 */

const PREVIEW_DELAY_MS = 300;
const MAX_BACKDATE_DAYS = 30;
const MAX_AHEAD_DAYS = 365;
const MAX_SPAN_DAYS = 60;
const REASON_MAX = 500;

const EXCLUDED_LABELS = {
  holiday: 'Holiday',
  weekly_off: 'Weekly off',
  not_employed: 'Outside your employment dates',
} as const;

type Field = 'leaveTypeId' | 'compOffEarnedOn' | 'startDate' | 'endDate' | 'halfDay' | 'reason';

function typeOption(type: LeaveType): string {
  const kind = type.kind === 'leave' ? '' : ` · ${LEAVE_KIND_LABELS[type.kind]}`;
  return `${type.name}${kind}${type.isPaid ? '' : ' · unpaid'}`;
}

function latest(...dates: string[]): string {
  return [...dates].sort().at(-1) ?? dates[0] ?? '';
}

function earliest(...dates: string[]): string {
  return [...dates].sort()[0] ?? '';
}

export function LeaveApplyDialog({
  onClose,
  onApplied,
  onUnauthorized,
}: {
  onClose: () => void;
  onApplied: (request: LeaveRequest, deduplicated: boolean) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const [today] = useState(todayIso);
  const firstField = useRef<HTMLSelectElement | null>(null);
  const attempt = useAttemptKey();

  const typesLoader = useCallback((signal: AbortSignal) => selfServiceApi.leave.types(signal), []);
  const types = useLoad(typesLoader, onUnauthorized, 'Could not load the leave types.');

  const [typeId, setTypeId] = useState<number | null>(null);
  const [earnedOn, setEarnedOn] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [halfDay, setHalfDay] = useState<HalfDay>('none');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const type = types.data?.find((entry) => entry.id === typeId) ?? null;
  const isCompOff = type?.isCompOff ?? false;
  const clear = (field: Field) => setErrors((current) => ({ ...current, [field]: undefined }));

  /* ------------------------------------------------- compensatory leave */

  const [compOff, setCompOff] = useState<{ validityDays: number; items: { date: string; label: string; useBy: string }[] } | null>(null);
  const [compOffError, setCompOffError] = useState<string | null>(null);

  useEffect(() => {
    if (!isCompOff || compOff) return undefined;
    const controller = new AbortController();
    selfServiceApi.leave
      .compOffDays(controller.signal)
      .then((result) =>
        setCompOff({
          validityDays: result.validityDays,
          items: result.items.map((day) => ({
            date: day.date,
            useBy: day.useBy,
            label: `${formatCalendarDay(day.date)} · ${day.reason === 'holiday' ? (day.holidayName ?? 'Holiday') : 'Weekly off'}`,
          })),
        }),
      )
      .catch((caught: unknown) => {
        if (isAbort(caught)) return;
        setCompOffError(readFailure(caught, onUnauthorized, 'Could not load the days you worked.'));
      });
    return () => controller.abort();
  }, [isCompOff, compOff, onUnauthorized]);

  const earned = compOff?.items.find((day) => day.date === earnedOn) ?? null;

  /* -------------------------------------------------------------- dates */

  const startMin = isCompOff && earned ? latest(addDaysToIsoDate(earned.date, 1), addDaysToIsoDate(today, -MAX_BACKDATE_DAYS)) : addDaysToIsoDate(today, -MAX_BACKDATE_DAYS);
  const startMax = isCompOff && earned ? earned.useBy : addDaysToIsoDate(today, MAX_AHEAD_DAYS);
  const endMax = isIsoDate(startDate)
    ? earliest(addDaysToIsoDate(startDate, MAX_SPAN_DAYS - 1), `${startDate.slice(0, 4)}-12-31`)
    : undefined;

  const halfDayAllowed = Boolean(type?.allowHalfDay && isIsoDate(startDate) && startDate === endDate);
  const effectiveHalfDay: HalfDay = halfDayAllowed ? halfDay : 'none';

  const chooseStart = (value: string) => {
    setStartDate(value);
    clear('startDate');
    clear('endDate');
    if (isCompOff) {
      setEndDate(value);
      return;
    }
    if (!isIsoDate(value)) return;
    const max = earliest(addDaysToIsoDate(value, MAX_SPAN_DAYS - 1), `${value.slice(0, 4)}-12-31`);
    if (!isIsoDate(endDate) || endDate < value || endDate > max) setEndDate(value);
  };

  /* ------------------------------------------------------------ preview */

  const draft: LeaveDraft | null =
    type && isIsoDate(startDate) && isIsoDate(endDate) && (!isCompOff || earnedOn)
      ? {
          leaveTypeId: type.id,
          startDate,
          endDate,
          halfDay: effectiveHalfDay,
          ...(isCompOff && earnedOn ? { compOffEarnedOn: earnedOn } : {}),
        }
      : null;
  const draftKey = draft ? JSON.stringify(draft) : null;

  const [preview, setPreview] = useState<{ key: string; result: LeavePreview } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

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
      selfServiceApi.leave
        .preview(JSON.parse(draftKey) as LeaveDraft, controller.signal)
        .then((result) => {
          setPreview({ key: draftKey, result });
          setPreviewError(null);
        })
        .catch((caught: unknown) => {
          if (isAbort(caught)) return;
          setPreview(null);
          setPreviewError(readFailure(caught, onUnauthorized, 'The days could not be checked just now.'));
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

  const current = preview && preview.key === draftKey ? preview.result : null;
  const blocked = previewing || (current !== null && current.problems.length > 0);

  /* ------------------------------------------------------------- submit */

  const submit = async () => {
    const found: Partial<Record<Field, string>> = {};
    if (!type) found.leaveTypeId = 'Choose what you are applying for.';
    if (isCompOff && !earnedOn) found.compOffEarnedOn = 'Choose the day you worked.';
    if (!isIsoDate(startDate)) found.startDate = isCompOff ? 'Choose the day you want off.' : 'Choose the first day.';
    if (!isIsoDate(endDate)) found.endDate = 'Choose the last day.';
    if (reason.trim().length < 3) found.reason = 'Say briefly why you need this.';
    if (Object.keys(found).length > 0 || !draft) {
      setErrors(found);
      setError(null);
      return;
    }

    const body = { ...draft, reason: reason.trim() };
    setBusy(true);
    setError(null);
    setProblems([]);
    setErrors({});
    try {
      const result = await selfServiceApi.leave.apply({ ...body, clientKey: attempt.keyFor(body) });
      attempt.done();
      onApplied(result.request, result.deduplicated);
    } catch (caught) {
      if (caught instanceof ApiError) {
        setErrors(caught.fieldErrors as Partial<Record<Field, string>>);
        const listed = problemsOf(caught.details);
        setProblems(listed.length > 1 ? listed : []);
      }
      const message = readFailure(caught, onUnauthorized, 'That could not be sent. Please try again.');
      if (message !== null) setError(message);
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (field: Field) =>
    errors[field] ? (
      <p className="field__error" role="alert">
        {errors[field]}
      </p>
    ) : null;

  const required = (
    <span className="field__required" aria-hidden="true">
      *
    </span>
  );

  return (
    <HrDialog
      title="Apply for leave"
      eyebrow="Leave"
      sub="Leave, work from home or field work. You are told in the HR app when it is decided."
      onClose={onClose}
      initialFocus={firstField}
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
              {problems.length > 0 ? (
                <ul className="hrl-problems">
                  {problems.map((problem) => (
                    <li key={problem}>{problem}</li>
                  ))}
                </ul>
              ) : null}
            </FormAlert>
          ) : null}

          {types.error ? <LoadError message={types.error} onRetry={types.reload} /> : null}
          {types.data === null ? (
            types.loading ? <LoaderBlock label="Loading…" minHeight="8rem" /> : null
          ) : types.data.length === 0 ? (
            <p className="tc-muted">Nothing can be applied for yet. Please contact HR.</p>
          ) : (
            <>
              <div className={`field${errors.leaveTypeId ? ' field--invalid' : ''}`}>
                <label className="field__label" htmlFor={id('type')}>
                  What for
                  {required}
                </label>
                <select
                  ref={firstField}
                  id={id('type')}
                  className="select"
                  value={typeId ?? ''}
                  disabled={busy}
                  aria-invalid={errors.leaveTypeId ? true : undefined}
                  onChange={(event) => {
                    const next = Number(event.target.value) || null;
                    setTypeId(next);
                    clear('leaveTypeId');
                    const chosen = types.data?.find((entry) => entry.id === next);
                    // A day off for a day worked is one day, chosen afresh.
                    if (chosen?.isCompOff || isCompOff) {
                      setStartDate('');
                      setEndDate('');
                      setEarnedOn('');
                    }
                  }}
                >
                  <option value="">Choose…</option>
                  {types.data.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {typeOption(entry)}
                    </option>
                  ))}
                </select>
                {fieldError('leaveTypeId')}
              </div>

              {isCompOff ? (
                <div className={`field${errors.compOffEarnedOn ? ' field--invalid' : ''}`}>
                  <label className="field__label" htmlFor={id('earned')}>
                    Day you worked
                    {required}
                  </label>
                  {compOffError ? (
                    <p className="field__error">{compOffError}</p>
                  ) : compOff === null ? (
                    <Loader inline size="sm" label="Loading the days you worked…" />
                  ) : compOff.items.length === 0 ? (
                    <p className="field__hint">
                      No weekly off or holiday you worked a full day on is free to use. Days worked can be used within{' '}
                      {compOff.validityDays} days.
                    </p>
                  ) : (
                    <select
                      id={id('earned')}
                      className="select"
                      value={earnedOn}
                      disabled={busy}
                      aria-invalid={errors.compOffEarnedOn ? true : undefined}
                      onChange={(event) => {
                        setEarnedOn(event.target.value);
                        setStartDate('');
                        setEndDate('');
                        clear('compOffEarnedOn');
                      }}
                    >
                      <option value="">Choose…</option>
                      {compOff.items.map((day) => (
                        <option key={day.date} value={day.date}>
                          {day.label}
                        </option>
                      ))}
                    </select>
                  )}
                  {fieldError('compOffEarnedOn')}
                </div>
              ) : null}

              <div className="tc-form__grid">
                <div className={`field${errors.startDate ? ' field--invalid' : ''}`}>
                  <label className="field__label" htmlFor={id('from')}>
                    {isCompOff ? 'Day off' : 'From'}
                    {required}
                  </label>
                  <input
                    id={id('from')}
                    className="input"
                    type="date"
                    value={startDate}
                    min={startMin}
                    max={startMax}
                    disabled={busy || !type || (isCompOff && !earned)}
                    aria-invalid={errors.startDate ? true : undefined}
                    onChange={(event) => chooseStart(event.target.value)}
                  />
                  {errors.startDate ? (
                    fieldError('startDate')
                  ) : (
                    <p className="field__hint">
                      {isCompOff
                        ? earned
                          ? `One working day, by ${formatCalendarDay(earned.useBy)}.`
                          : 'Choose the day you worked first.'
                        : `Up to ${MAX_BACKDATE_DAYS} days back.`}
                    </p>
                  )}
                </div>

                {isCompOff ? null : (
                  <div className={`field${errors.endDate ? ' field--invalid' : ''}`}>
                    <label className="field__label" htmlFor={id('to')}>
                      To
                      {required}
                    </label>
                    <input
                      id={id('to')}
                      className="input"
                      type="date"
                      value={endDate}
                      min={isIsoDate(startDate) ? startDate : undefined}
                      max={endMax}
                      disabled={busy || !type || !isIsoDate(startDate)}
                      aria-invalid={errors.endDate ? true : undefined}
                      onChange={(event) => {
                        setEndDate(event.target.value);
                        clear('endDate');
                      }}
                    />
                    {fieldError('endDate')}
                  </div>
                )}
              </div>

              {halfDayAllowed ? (
                <fieldset className="hrl-radio-row">
                  <legend className="field__label">Duration</legend>
                  {(['none', 'first_half', 'second_half'] as const).map((value) => (
                    <label key={value} className="hrl-radio">
                      <input
                        type="radio"
                        name={id('half')}
                        value={value}
                        checked={halfDay === value}
                        disabled={busy}
                        onChange={() => setHalfDay(value)}
                      />
                      {HALF_DAY_LABELS[value]}
                    </label>
                  ))}
                </fieldset>
              ) : null}

              <div className="hrl-preview" aria-live="polite">
                {draftKey === null ? null : previewing ? (
                  <Loader inline size="sm" label="Checking…" />
                ) : previewError ? (
                  <p className="field__error">{previewError}</p>
                ) : current ? (
                  <>
                    {current.problems.length === 0 ? (
                      <span className="hrl-preview__ok">
                        <Icon name="check" size={15} />
                        {current.days > 0
                          ? `${formatDays(current.days)} — this can be sent`
                          : 'None of these dates is a working day for you'}
                      </span>
                    ) : (
                      <ul className="field__error hrl-problems" role="alert">
                        {current.problems.map((problem) => (
                          <li key={problem}>{problem}</li>
                        ))}
                      </ul>
                    )}
                    {current.excluded.length > 0 ? (
                      <div className="mhr-excluded">
                        <span className="tc-muted">Not counted:</span>
                        <ul>
                          {current.excluded.map((day) => (
                            <li key={day.date}>
                              {formatCalendarDay(day.date)} — {day.name ?? EXCLUDED_LABELS[day.reason]}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>

              <div className={`field${errors.reason ? ' field--invalid' : ''}`}>
                <label className="field__label" htmlFor={id('reason')}>
                  Reason
                  {required}
                </label>
                <textarea
                  id={id('reason')}
                  className="textarea tc-textarea--short"
                  maxLength={REASON_MAX}
                  value={reason}
                  disabled={busy}
                  placeholder="For example: a family function out of town."
                  aria-invalid={errors.reason ? true : undefined}
                  onChange={(event) => {
                    setReason(event.target.value);
                    clear('reason');
                  }}
                />
                {errors.reason ? (
                  fieldError('reason')
                ) : (
                  <p className="field__hint">Read by whoever decides it. {REASON_MAX - reason.length} characters left.</p>
                )}
              </div>
            </>
          )}
        </div>

        <div className="tc-dialog__foot">
          {blocked && current && current.problems.length > 0 ? (
            <p className="tc-dialog__foot-note">Change the dates or the type to send this.</p>
          ) : null}
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn--primary"
            disabled={busy || blocked || !types.data?.length}
            aria-busy={busy || undefined}
          >
            {busy ? <ButtonSpinner /> : null}
            Send request
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
