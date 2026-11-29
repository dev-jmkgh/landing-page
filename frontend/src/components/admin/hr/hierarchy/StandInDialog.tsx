'use client';

import { useId, useState } from 'react';
import { ButtonSpinner } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { formatLeaveRange, type HrEmployeeOption } from '@/lib/hrLeave';
import { MAX_STAND_IN_DAYS, hierarchyAdminApi, type Delegation } from '@/lib/hrWorkflow';
import { todayIso } from '@/lib/telecalling';
import { EmployeePicker } from '../leave/EmployeePicker';
import { HrDialog, writeFailure } from '../leave/shared';
import { accountSearch } from '../workflow/shared';

/**
 * Names a stand-in: for a stretch of days, someone else may act on an approver's approvals
 * as well as them. One stand-in per approver at a time, from today at the earliest, for at
 * most 120 days. A stand-in's own stand-in does not inherit.
 */

type FieldKey = 'delegatorAccountId' | 'delegateAccountId' | 'startsOn' | 'endsOn' | 'reason';

/** Days from one `YYYY-MM-DD` to another, inclusive. */
function daysInclusive(from: string, to: string): number {
  const start = Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)));
  const end = Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10)));
  return Math.round((end - start) / 86_400_000) + 1;
}

export function StandInDialog({
  onClose,
  onSaved,
  onUnauthorized,
}: {
  onClose: () => void;
  onSaved: (saved: Delegation, message: string) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (suffix: string) => `${uid}-${suffix}`;
  const today = todayIso();

  const [delegator, setDelegator] = useState<HrEmployeeOption | null>(null);
  const [delegate, setDelegate] = useState<HrEmployeeOption | null>(null);
  const [startsOn, setStartsOn] = useState(today);
  const [endsOn, setEndsOn] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldKey, string>>>({});

  const check = (): Partial<Record<FieldKey, string>> => {
    const errors: Partial<Record<FieldKey, string>> = {};
    if (!delegator) errors.delegatorAccountId = 'Choose whose approvals are handed over.';
    if (!delegate) errors.delegateAccountId = 'Choose who stands in.';
    else if (delegator && delegate.id === delegator.id) errors.delegateAccountId = 'Someone cannot stand in for themselves.';
    if (!startsOn) errors.startsOn = 'Choose the first day.';
    else if (startsOn < today) errors.startsOn = 'A stand-in starts today or later.';
    if (!endsOn) errors.endsOn = 'Choose the last day.';
    else if (startsOn && endsOn < startsOn) errors.endsOn = 'The last day cannot be before the first.';
    else if (startsOn && daysInclusive(startsOn, endsOn) > MAX_STAND_IN_DAYS) {
      errors.endsOn = `At most ${MAX_STAND_IN_DAYS} days at a time.`;
    }
    return errors;
  };

  const submit = async () => {
    setError(null);
    const errors = check();
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0 || !delegator || !delegate) {
      setError('Some of this needs a second look.');
      return;
    }
    setSaving(true);
    try {
      const saved = await hierarchyAdminApi.createDelegation({
        delegatorAccountId: delegator.id,
        delegateAccountId: delegate.id,
        startsOn,
        endsOn,
        reason: reason.trim() || null,
      });
      onSaved(
        saved,
        `${saved.delegateName} stands in for ${saved.delegatorName}, ${formatLeaveRange(
          saved.startsOn,
          saved.endsOn,
        )}, and can act on their approvals as well as them.`,
      );
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        'Only someone who may manage reporting lines can name a stand-in for another person.',
        'The stand-in could not be saved.',
      );
      if (message === null) return;
      if (caught instanceof ApiError) setFieldErrors(caught.fieldErrors as Partial<Record<FieldKey, string>>);
      setError(message);
    } finally {
      setSaving(false);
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
    <HrDialog title="Name a stand-in" eyebrow="Stand-in approver" onClose={onClose}>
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
            label="Whose approvals"
            value={delegator}
            onChange={setDelegator}
            search={accountSearch}
            inline
            disabled={saving}
            autoFocus
            hint="The approver who will be away. Their approvals stay theirs as well."
            error={fieldErrors.delegatorAccountId}
            onUnauthorized={onUnauthorized}
          />

          <EmployeePicker
            label="Who stands in"
            value={delegate}
            onChange={setDelegate}
            search={accountSearch}
            inline
            disabled={saving}
            hint="They can approve or reject what waits for the approver, for these days only."
            error={fieldErrors.delegateAccountId}
            onUnauthorized={onUnauthorized}
          />

          <div className="tc-form__grid">
            <div className={`field${fieldErrors.startsOn ? ' field--invalid' : ''}`}>
              <label className="field__label" htmlFor={id('start')}>
                First day
              </label>
              <input
                id={id('start')}
                className="input"
                type="date"
                min={today}
                value={startsOn}
                disabled={saving}
                aria-invalid={fieldErrors.startsOn ? true : undefined}
                aria-describedby={fieldErrors.startsOn ? id('startsOn-error') : undefined}
                onChange={(event) => setStartsOn(event.target.value)}
              />
              {errorLine('startsOn')}
            </div>
            <div className={`field${fieldErrors.endsOn ? ' field--invalid' : ''}`}>
              <label className="field__label" htmlFor={id('end')}>
                Last day
              </label>
              <input
                id={id('end')}
                className="input"
                type="date"
                min={startsOn || today}
                value={endsOn}
                disabled={saving}
                aria-invalid={fieldErrors.endsOn ? true : undefined}
                aria-describedby={fieldErrors.endsOn ? id('endsOn-error') : id('end-hint')}
                onChange={(event) => setEndsOn(event.target.value)}
              />
              {fieldErrors.endsOn ? (
                errorLine('endsOn')
              ) : (
                <p className="field__hint" id={id('end-hint')}>
                  Up to {MAX_STAND_IN_DAYS} days, both days included.
                </p>
              )}
            </div>
          </div>

          <div className={`field${fieldErrors.reason ? ' field--invalid' : ''}`}>
            <label className="field__label" htmlFor={id('reason')}>
              Reason (optional)
            </label>
            <textarea
              id={id('reason')}
              className="textarea tc-textarea--short"
              maxLength={300}
              value={reason}
              disabled={saving}
              placeholder="e.g. On leave for two weeks"
              onChange={(event) => setReason(event.target.value)}
            />
            {errorLine('reason')}
          </div>

          <p className="tc-dialog__note">
            One stand-in per approver at a time. A stand-in’s own stand-in does not take over their approvals.
          </p>
        </div>

        <div className="tc-dialog__foot">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={saving} aria-busy={saving || undefined}>
            {saving ? <ButtonSpinner /> : null}
            Name the stand-in
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
