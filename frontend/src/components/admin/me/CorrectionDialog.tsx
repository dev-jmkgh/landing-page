'use client';

import { useId, useRef, useState } from 'react';
import { ButtonSpinner } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { ApiError } from '@/lib/api';
import { formatCalendarDay } from '@/lib/hrLeave';
import { addDaysToIsoDate, isIsoDate, todayIso } from '@/lib/telecalling';
import { selfServiceApi, type Regularisation } from '@/lib/selfService';
import { HrDialog, readFailure } from './shared';

/**
 * Asking for an attendance correction: the day, the times that should stand, and why.
 * Either time may be left empty when only the other is wrong.
 */

const MAX_BACKDATE_DAYS = 30;
const REASON_MIN = 5;
const REASON_MAX = 500;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

type Field = 'workDate' | 'checkInAt' | 'checkOutAt' | 'reason';

export function CorrectionDialog({
  initialDate,
  onClose,
  onRaised,
  onUnauthorized,
}: {
  initialDate: string | null;
  onClose: () => void;
  onRaised: (request: Regularisation) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const [today] = useState(todayIso);
  const firstField = useRef<HTMLInputElement | null>(null);

  const [workDate, setWorkDate] = useState(initialDate ?? '');
  const [checkIn, setCheckIn] = useState('');
  const [checkOut, setCheckOut] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const clear = (field: Field) => setErrors((current) => ({ ...current, [field]: undefined }));

  const submit = async () => {
    const found: Partial<Record<Field, string>> = {};
    if (!isIsoDate(workDate)) found.workDate = 'Choose the day.';
    else if (workDate > today) found.workDate = 'Choose today or an earlier day.';
    if (checkIn && !TIME.test(checkIn)) found.checkInAt = 'Enter a time.';
    if (checkOut && !TIME.test(checkOut)) found.checkOutAt = 'Enter a time.';
    if (!checkIn && !checkOut) found.checkInAt = 'Give a check-in time, a check-out time, or both.';
    if (checkIn && checkOut && checkOut <= checkIn) found.checkOutAt = 'The check-out must be after the check-in.';
    if (reason.trim().length < REASON_MIN) found.reason = 'Say why this needs correcting.';
    if (Object.keys(found).length > 0) {
      setErrors(found);
      setError(null);
      return;
    }

    setBusy(true);
    setError(null);
    setErrors({});
    try {
      const request = await selfServiceApi.attendance.raiseCorrection({
        workDate,
        checkInAt: checkIn || null,
        checkOutAt: checkOut || null,
        reason: reason.trim(),
      });
      onRaised(request);
    } catch (caught) {
      if (caught instanceof ApiError) setErrors(caught.fieldErrors as Partial<Record<Field, string>>);
      const message = readFailure(caught, onUnauthorized, 'The correction could not be sent. Please try again.');
      if (message !== null) setError(message);
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (field: Field) =>
    errors[field] ? (
      <p className="field__error" id={id(`${field}-error`)} role="alert">
        {errors[field]}
      </p>
    ) : null;

  return (
    <HrDialog
      title="Ask for an attendance correction"
      eyebrow="Attendance"
      sub="Give the times that should stand for that day. HR or your manager decides, and you are told in the HR app."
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
          {error ? <FormAlert variant="error">{error}</FormAlert> : null}

          <div className={`field${errors.workDate ? ' field--invalid' : ''}`}>
            <label className="field__label" htmlFor={id('day')}>
              Day
              <span className="field__required" aria-hidden="true">
                *
              </span>
            </label>
            <input
              ref={firstField}
              id={id('day')}
              className="input"
              type="date"
              value={workDate}
              min={addDaysToIsoDate(today, -MAX_BACKDATE_DAYS)}
              max={today}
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
                {isIsoDate(workDate) ? formatCalendarDay(workDate) : `Within the last ${MAX_BACKDATE_DAYS} days.`}
              </p>
            )}
          </div>

          <div className="tc-form__grid">
            <div className={`field${errors.checkInAt ? ' field--invalid' : ''}`}>
              <label className="field__label" htmlFor={id('in')}>
                Check-in
              </label>
              <input
                id={id('in')}
                className="input"
                type="time"
                value={checkIn}
                disabled={busy}
                aria-invalid={errors.checkInAt ? true : undefined}
                onChange={(event) => {
                  setCheckIn(event.target.value);
                  clear('checkInAt');
                }}
              />
              {fieldError('checkInAt')}
            </div>
            <div className={`field${errors.checkOutAt ? ' field--invalid' : ''}`}>
              <label className="field__label" htmlFor={id('out')}>
                Check-out
              </label>
              <input
                id={id('out')}
                className="input"
                type="time"
                value={checkOut}
                disabled={busy}
                aria-invalid={errors.checkOutAt ? true : undefined}
                onChange={(event) => {
                  setCheckOut(event.target.value);
                  clear('checkOutAt');
                }}
              />
              {fieldError('checkOutAt')}
            </div>
          </div>
          <p className="field__hint" style={{ marginTop: 0 }}>
            India time (IST). Leave one empty if only the other is wrong.
          </p>

          <div className={`field${errors.reason ? ' field--invalid' : ''}`}>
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
              disabled={busy}
              placeholder="For example: my phone ran out of battery before I could check out."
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
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy} aria-busy={busy || undefined}>
            {busy ? <ButtonSpinner /> : null}
            Send
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
