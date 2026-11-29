'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ButtonSpinner, Loader } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { minutesAsHours } from '@/lib/hr';
import { formatCalendarDay } from '@/lib/hrLeave';
import { PERMISSION_RULES, minutesBetween, problemsOf } from '@/lib/hrPermission';
import { addDaysToIsoDate, isIsoDate, todayIso } from '@/lib/telecalling';
import {
  selfServiceApi,
  type PermissionDraft,
  type PermissionPolicy,
  type PermissionPreview,
  type PermissionRequest,
} from '@/lib/selfService';
import { HrDialog, isAbort, readFailure, useAttemptKey } from './shared';

/**
 * Asking for permission: a day, a time slot, and why. Each change is checked by the
 * server as it settles, so whether it would be accepted — and why not — shows first.
 */

const PREVIEW_DELAY_MS = 300;
const REASON_MAX = 500;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

type Field = 'workDate' | 'startTime' | 'endTime' | 'reason';

export function PermissionApplyDialog({
  policy,
  onClose,
  onApplied,
  onUnauthorized,
}: {
  policy: PermissionPolicy;
  onClose: () => void;
  onApplied: (request: PermissionRequest, deduplicated: boolean) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const [today] = useState(todayIso);
  const firstField = useRef<HTMLInputElement | null>(null);
  const attempt = useAttemptKey();

  const [workDate, setWorkDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const clear = (field: Field) => setErrors((current) => ({ ...current, [field]: undefined }));
  const span = minutesBetween(startTime, endTime);

  /* ------------------------------------------------------------ preview */

  const draftKey =
    isIsoDate(workDate) && TIME.test(startTime) && TIME.test(endTime) && span !== null && span > 0
      ? JSON.stringify({ workDate, startTime, endTime } satisfies PermissionDraft)
      : null;

  const [preview, setPreview] = useState<{ key: string; result: PermissionPreview } | null>(null);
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
      selfServiceApi.permissions
        .preview(JSON.parse(draftKey) as PermissionDraft, controller.signal)
        .then((result) => {
          setPreview({ key: draftKey, result });
          setPreviewError(null);
        })
        .catch((caught: unknown) => {
          if (isAbort(caught)) return;
          setPreview(null);
          setPreviewError(readFailure(caught, onUnauthorized, 'It could not be checked just now.'));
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
    if (!isIsoDate(workDate)) found.workDate = 'Choose the day.';
    if (!TIME.test(startTime)) found.startTime = 'Enter the start time.';
    if (!TIME.test(endTime)) found.endTime = 'Enter the end time.';
    else if (span !== null && span <= 0) found.endTime = 'The end time must be after the start time.';
    else if (span !== null && span < PERMISSION_RULES.minMinutes) {
      found.endTime = `A permission is at least ${PERMISSION_RULES.minMinutes} minutes.`;
    }
    if (reason.trim().length < 3) found.reason = 'Say briefly why.';
    if (Object.keys(found).length > 0) {
      setErrors(found);
      setError(null);
      return;
    }

    const body = { workDate, startTime, endTime, reason: reason.trim() };
    setBusy(true);
    setError(null);
    setProblems([]);
    setErrors({});
    try {
      const result = await selfServiceApi.permissions.apply({ ...body, clientKey: attempt.keyFor(body) });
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
      title="Ask for permission"
      eyebrow="Permission"
      sub={`A few hours off within a working day. Up to ${minutesAsHours(policy.monthlyMinutes)} a month.`}
      onClose={onClose}
      initialFocus={firstField}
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

          <div className={`field${errors.workDate ? ' field--invalid' : ''}`}>
            <label className="field__label" htmlFor={id('day')}>
              Day
              {required}
            </label>
            <input
              ref={firstField}
              id={id('day')}
              className="input"
              type="date"
              value={workDate}
              min={addDaysToIsoDate(today, -PERMISSION_RULES.maxBackdateDays)}
              max={addDaysToIsoDate(today, PERMISSION_RULES.maxAheadDays)}
              disabled={busy}
              aria-invalid={errors.workDate ? true : undefined}
              onChange={(event) => {
                setWorkDate(event.target.value);
                clear('workDate');
              }}
            />
            {errors.workDate ? (
              fieldError('workDate')
            ) : (
              <p className="field__hint">
                {isIsoDate(workDate)
                  ? formatCalendarDay(workDate)
                  : `A working day, up to ${PERMISSION_RULES.maxBackdateDays} days back.`}
              </p>
            )}
          </div>

          <div className="tc-form__grid">
            <div className={`field${errors.startTime ? ' field--invalid' : ''}`}>
              <label className="field__label" htmlFor={id('from')}>
                From
                {required}
              </label>
              <input
                id={id('from')}
                className="input"
                type="time"
                value={startTime}
                disabled={busy}
                aria-invalid={errors.startTime ? true : undefined}
                onChange={(event) => {
                  setStartTime(event.target.value);
                  clear('startTime');
                }}
              />
              {fieldError('startTime')}
            </div>
            <div className={`field${errors.endTime ? ' field--invalid' : ''}`}>
              <label className="field__label" htmlFor={id('to')}>
                To
                {required}
              </label>
              <input
                id={id('to')}
                className="input"
                type="time"
                value={endTime}
                disabled={busy}
                aria-invalid={errors.endTime ? true : undefined}
                onChange={(event) => {
                  setEndTime(event.target.value);
                  clear('endTime');
                }}
              />
              {errors.endTime ? (
                fieldError('endTime')
              ) : span !== null && span > 0 ? (
                <p className="field__hint">{minutesAsHours(span)}</p>
              ) : null}
            </div>
          </div>
          <p className="field__hint" style={{ marginTop: 0 }}>
            India time (IST). At least {PERMISSION_RULES.minMinutes} minutes. Permission from the start of your shift
            also covers arriving late until it ends.
          </p>

          <div className="hrl-preview" aria-live="polite">
            {draftKey === null ? null : previewing ? (
              <Loader inline size="sm" label="Checking…" />
            ) : previewError ? (
              <p className="field__error">{previewError}</p>
            ) : current ? (
              current.problems.length === 0 ? (
                <span className="hrl-preview__ok">
                  <Icon name="check" size={15} />
                  {minutesAsHours(current.minutes)} — this can be sent
                </span>
              ) : (
                <ul className="field__error hrl-problems" role="alert">
                  {current.problems.map((problem) => (
                    <li key={problem}>{problem}</li>
                  ))}
                </ul>
              )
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
              placeholder="For example: a bank appointment in the morning."
              aria-invalid={errors.reason ? true : undefined}
              onChange={(event) => {
                setReason(event.target.value);
                clear('reason');
              }}
            />
            {errors.reason ? fieldError('reason') : <p className="field__hint">{REASON_MAX - reason.length} characters left.</p>}
          </div>
        </div>

        <div className="tc-dialog__foot">
          {current && current.problems.length > 0 ? (
            <p className="tc-dialog__foot-note">Change the day or the times to send this.</p>
          ) : null}
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy || blocked} aria-busy={busy || undefined}>
            {busy ? <ButtonSpinner /> : null}
            Send request
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
