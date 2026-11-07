'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { DataTable } from '@/components/admin/DataTable';
import { ButtonSpinner, LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { todayIso } from '@/lib/telecalling';
import {
  LEDGER_ENTRY_LABELS,
  formatCalendarDate,
  formatDayCount,
  formatDays,
  isHalfStep,
  leaveAdminApi,
  type LedgerEntry,
  type LedgerPage,
} from '@/lib/hrLeave';
import { EmptyPanel, Pager, Tag, TableSkeleton } from '../../telecalling/shared';
import { HrDialog, isAbort, pageCount, readFailure, writeFailure } from './shared';

/**
 * One employee's Earned Leave account: every credit, debit, reversal and adjustment, newest
 * first, with the balance after each line — read from the server a page at a time.
 *
 * The balance is HR's to see; the employee's app shows none of it. An administrator can
 * add an adjustment here (an opening balance carried over, a correction); everything else
 * in the ledger is written by the system — the monthly credit, and approvals and
 * cancellations of Earned Leave.
 */

const PAGE_SIZE = 10;

export type LedgerEmployee = { id: number; name: string; employeeCode: string };

export function EarnedLeaveLedger({
  employee,
  onChanged,
  onUnauthorized,
}: {
  employee: LedgerEmployee;
  /** After an adjustment, so a balance shown elsewhere can be read again. */
  onChanged?: () => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const [page, setPage] = useState(1);
  const [data, setData] = useState<LedgerPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adjusting, setAdjusting] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    setError(null);
    try {
      setData(await leaveAdminApi.ledger(employee.id, page, PAGE_SIZE, controller.signal));
    } catch (caught) {
      if (isAbort(caught)) return;
      const message = readFailure(caught, onUnauthorized, 'Could not load the Earned Leave ledger.');
      if (message !== null) setError(message);
    } finally {
      if (abort.current === controller) setLoading(false);
    }
  }, [employee.id, page, onUnauthorized]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => abort.current?.abort(), []);

  const typeName = data?.leaveType.name ?? 'Earned Leave';

  return (
    <section className="hrl-ledger" aria-labelledby={`${uid}-title`}>
      <div className="hrl-ledger__head">
        <div>
          <h3 className="hrl-ledger__title" id={`${uid}-title`}>
            {typeName} ledger
          </h3>
          <p className="tc-muted hrl-ledger__sub">
            1 day is credited on the 1st for each month worked with no loss of pay, once confirmed
            and not on notice. Carried forward.
          </p>
        </div>
        <div className="hrl-ledger__balance" aria-live="polite">
          <span className="hrl-ledger__balance-value">{data ? formatDayCount(data.balance) : '—'}</span>
          <span className="hrl-ledger__balance-label">Balance now</span>
        </div>
        <button
          type="button"
          className="btn btn--outline btn--sm"
          onClick={() => {
            setNotice(null);
            setAdjusting(true);
          }}
          disabled={!data}
        >
          <Icon name="add" size={15} />
          Adjust balance
        </button>
      </div>

      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}

      {data === null ? (
        loading ? (
          <TableSkeleton rows={3} />
        ) : null
      ) : data.items.length === 0 ? (
        <EmptyPanel
          title="Nothing in the ledger yet"
          message={`${employee.name} has had no ${typeName} credited, taken or adjusted. Credits arrive on the 1st of each month; an opening balance can be added with “Adjust balance”.`}
        />
      ) : (
        <LoadingOverlay busy={loading}>
          <DataTable
            rows={data.items}
            rowKey={(row) => row.id}
            minWidth="46rem"
            caption={`${typeName} ledger for ${employee.name}, newest first`}
            columns={[
              {
                key: 'date',
                header: 'Date',
                width: '8.5rem',
                nowrap: true,
                render: (row) => formatCalendarDate(row.entryDate),
              },
              {
                key: 'entry',
                header: 'Entry',
                render: (row) => <LedgerLine entry={row} />,
              },
              {
                key: 'days',
                header: 'Days',
                align: 'end',
                width: '6rem',
                nowrap: true,
                render: (row) => (
                  <span className={row.days < 0 ? 'tc-cell-bad' : 'hrl-ledger__plus'}>
                    {row.days > 0 ? '+' : '−'}
                    {formatDayCount(Math.abs(row.days))}
                  </span>
                ),
              },
              {
                key: 'balance',
                header: 'Balance',
                align: 'end',
                width: '6.5rem',
                nowrap: true,
                render: (row) => <strong>{formatDayCount(row.balanceAfter)}</strong>,
              },
            ]}
          />
          <Pager
            page={data.page}
            totalPages={pageCount(data)}
            total={data.total}
            noun="entry"
            nounPlural="entries"
            busy={loading}
            onChange={setPage}
          />
        </LoadingOverlay>
      )}

      {adjusting && data ? (
        <LedgerAdjustDialog
          employee={employee}
          typeName={typeName}
          balance={data.balance}
          onClose={() => setAdjusting(false)}
          onSaved={(message) => {
            setAdjusting(false);
            setNotice(message);
            if (page === 1) void load();
            else setPage(1);
            onChanged?.();
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </section>
  );
}

function LedgerLine({ entry }: { entry: LedgerEntry }) {
  const detail =
    entry.kind === 'credit' && entry.period
      ? null
      : [entry.note, entry.createdByName ? `by ${entry.createdByName}` : null].filter(Boolean).join(' · ');
  return (
    <span className="hrl-ledger__line">
      <span>
        <Tag tone={entry.kind === 'debit' ? 'warn' : entry.kind === 'adjustment' ? 'progress' : 'good'}>
          {LEDGER_ENTRY_LABELS[entry.kind]}
        </Tag>{' '}
        {entry.kind === 'credit' && entry.note ? entry.note : null}
        {entry.leaveRequestId ? <span className="tc-muted tc-mono"> request #{entry.leaveRequestId}</span> : null}
      </span>
      {detail ? <span className="tc-muted">{detail}</span> : null}
    </span>
  );
}

const NOTE_MAX = 255;

/**
 * Adds days to an Earned Leave account, or takes them off: an opening balance carried over
 * from before the system, or a correction. Never zero, whole or half days, and always with
 * a reason — it is audited with the balance before and after.
 */
function LedgerAdjustDialog({
  employee,
  typeName,
  balance,
  onClose,
  onSaved,
  onUnauthorized,
}: {
  employee: LedgerEmployee;
  typeName: string;
  balance: number;
  onClose: () => void;
  onSaved: (message: string) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const today = todayIso();
  const [direction, setDirection] = useState<'add' | 'remove'>('add');
  const [days, setDays] = useState('');
  const [entryDate, setEntryDate] = useState(today);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const daysRef = useRef<HTMLInputElement | null>(null);

  const parsed = days.trim() === '' ? NaN : Number(days);
  const daysError =
    days.trim() === ''
      ? 'Enter the number of days.'
      : !Number.isFinite(parsed) || parsed <= 0 || parsed > 365
        ? 'Use a number of days from 0.5 to 365.'
        : !isHalfStep(parsed)
          ? 'Use whole or half days, e.g. 3 or 2.5.'
          : null;
  const signed = direction === 'add' ? parsed : -parsed;
  const after = Number.isFinite(parsed) && !daysError ? Math.round((balance + signed) * 10) / 10 : null;

  const submit = async () => {
    if (daysError) {
      setError(daysError);
      daysRef.current?.focus();
      return;
    }
    if (note.trim().length < 3) {
      setError('Say why the balance is being adjusted.');
      return;
    }
    if (entryDate > today) {
      setError('An adjustment cannot be dated in the future.');
      return;
    }
    setSaving(true);
    setError(null);
    setFieldErrors({});
    try {
      const balanceNow = await leaveAdminApi.adjustLedger({
        userId: employee.id,
        days: signed,
        entryDate,
        note: note.trim(),
      });
      onSaved(
        `${direction === 'add' ? 'Added' : 'Took off'} ${formatDays(parsed)} of ${typeName} for ${
          employee.name
        }. Balance now ${formatDays(balanceNow)}.`,
      );
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        'Only an administrator can adjust a leave balance.',
        'The adjustment could not be saved.',
      );
      if (message === null) return;
      setError(message);
      if (caught instanceof ApiError) setFieldErrors(caught.fieldErrors);
    } finally {
      setSaving(false);
    }
  };

  return (
    <HrDialog
      title={`Adjust ${typeName}`}
      eyebrow="Leave ledger"
      sub={`${employee.name} · ${employee.employeeCode}`}
      label={`Adjust ${typeName} for ${employee.name}`}
      onClose={onClose}
      initialFocus={daysRef}
    >
      <div className="tc-dialog__body">
        {error ? <FormAlert variant="error">{error}</FormAlert> : null}

        <dl className="tc-facts">
          <dt>Balance now</dt>
          <dd>{formatDays(balance)}</dd>
          {after !== null ? (
            <>
              <dt>After this</dt>
              <dd>
                <strong>{formatDays(after)}</strong>
                {after < 0 ? <Tag tone="bad">Below zero</Tag> : null}
              </dd>
            </>
          ) : null}
        </dl>

        <fieldset className="hrl-radio-row">
          <legend className="field__label">Change</legend>
          <label className="hrl-radio">
            <input
              type="radio"
              name={`${uid}-direction`}
              checked={direction === 'add'}
              disabled={saving}
              onChange={() => setDirection('add')}
            />
            Add days
          </label>
          <label className="hrl-radio">
            <input
              type="radio"
              name={`${uid}-direction`}
              checked={direction === 'remove'}
              disabled={saving}
              onChange={() => setDirection('remove')}
            />
            Take days off
          </label>
        </fieldset>

        <div className="tc-form__grid">
          <div className={`field${fieldErrors.days ? ' field--invalid' : ''}`}>
            <label className="field__label" htmlFor={`${uid}-days`}>
              Days
              <span className="field__required" aria-hidden="true">
                *
              </span>
            </label>
            <input
              ref={daysRef}
              id={`${uid}-days`}
              className="input"
              type="number"
              inputMode="decimal"
              min={0.5}
              max={365}
              step={0.5}
              required
              value={days}
              disabled={saving}
              aria-describedby={`${uid}-days-hint`}
              onChange={(event) => setDays(event.target.value)}
            />
            <p className={fieldErrors.days ? 'field__error' : 'field__hint'} id={`${uid}-days-hint`}>
              {fieldErrors.days ?? (days !== '' && daysError ? daysError : 'Whole or half days.')}
            </p>
          </div>

          <div className={`field${fieldErrors.entryDate ? ' field--invalid' : ''}`}>
            <label className="field__label" htmlFor={`${uid}-date`}>
              Effective date
            </label>
            <input
              id={`${uid}-date`}
              className="input"
              type="date"
              max={today}
              value={entryDate}
              disabled={saving}
              onChange={(event) => setEntryDate(event.target.value || today)}
            />
            <p className={fieldErrors.entryDate ? 'field__error' : 'field__hint'}>
              {fieldErrors.entryDate ?? 'Where it sits in the ledger. Today or earlier.'}
            </p>
          </div>
        </div>

        <div className={`field${fieldErrors.note ? ' field--invalid' : ''}`}>
          <label className="field__label" htmlFor={`${uid}-note`}>
            Reason
            <span className="field__required" aria-hidden="true">
              *
            </span>
          </label>
          <input
            id={`${uid}-note`}
            className="input"
            maxLength={NOTE_MAX}
            value={note}
            disabled={saving}
            placeholder="e.g. Opening balance carried over from the old system"
            onChange={(event) => setNote(event.target.value)}
          />
          <p className={fieldErrors.note ? 'field__error' : 'field__hint'}>
            {fieldErrors.note ?? 'Kept in the ledger and the audit log.'}
          </p>
        </div>
      </div>

      <div className="tc-dialog__foot">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={saving}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => void submit()}
          disabled={saving}
          aria-busy={saving || undefined}
        >
          {saving ? <ButtonSpinner /> : null}
          Save adjustment
        </button>
      </div>
    </HrDialog>
  );
}
