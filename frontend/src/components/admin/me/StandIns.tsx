'use client';

import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useDialogs } from '@/components/admin/ConfirmDialog';
import { CellActions, CellStack, DataTable, type Column } from '@/components/admin/DataTable';
import { ButtonSpinner, Loader, LoaderBlock, LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { formatCalendarDay, formatLeaveRange } from '@/lib/hrLeave';
import { addDaysToIsoDate, isIsoDate, todayIso } from '@/lib/telecalling';
import {
  DELEGATION_STATUS_LABELS,
  MAX_STAND_IN_DAYS,
  approvalsApi,
  pagesIn,
  type AccountChoice,
  type Delegation,
  type Page,
} from '@/lib/selfService';
import { Pager, Tag } from '../telecalling/shared';
import { HrDialog, LoadError, isAbort, readFailure, useLoad } from './shared';

/**
 * "My stand-in": someone who decides your approvals while you are away, for the dates you
 * choose, and the stand-ins others have named you for. One at a time; an approver may end
 * their own early.
 */

const PAGE_SIZE = 5;
const PEOPLE_PAGE_SIZE = 6;

const STATUS_TONE: Record<Delegation['status'], 'good' | 'progress' | 'neutral'> = {
  active: 'good',
  upcoming: 'progress',
  ended: 'neutral',
  revoked: 'neutral',
};

export function StandIns({ canName, onUnauthorized }: { canName: boolean; onUnauthorized: () => void }) {
  const uid = useId();
  const dialogs = useDialogs();
  const [page, setPage] = useState(1);
  const [naming, setNaming] = useState(false);
  const [ending, setEnding] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loader = useCallback(
    (signal: AbortSignal) => approvalsApi.delegations({ page, pageSize: PAGE_SIZE }, signal),
    [page],
  );
  const list = useLoad(loader, onUnauthorized, 'Could not load your stand-ins.');

  const end = async (row: Delegation) => {
    const confirmed = await dialogs.confirm({
      title: `End ${row.delegateName}'s stand-in?`,
      message:
        row.status === 'upcoming'
          ? 'It will not start. Your approvals stay with you.'
          : 'From now on your approvals come back to you.',
      confirmLabel: 'End it',
      cancelLabel: 'Keep it',
      danger: true,
    });
    if (!confirmed) return;
    setEnding(row.id);
    setError(null);
    try {
      await approvalsApi.revokeDelegation(row.id);
      setNotice(`${row.delegateName} no longer stands in for you.`);
      list.reload();
    } catch (caught) {
      const message = readFailure(caught, onUnauthorized, 'It could not be ended. Please try again.');
      if (message !== null) setError(message);
    } finally {
      setEnding(null);
    }
  };

  const columns: Column<Delegation>[] = [
    {
      key: 'who',
      header: 'Who',
      render: (row) => (
        <CellStack
          primary={
            row.direction === 'given'
              ? `${row.delegateName} stands in for you`
              : `You stand in for ${row.delegatorName}`
          }
          secondary={row.reason ?? undefined}
        />
      ),
    },
    {
      key: 'dates',
      header: 'Dates',
      width: '14rem',
      render: (row) => (
        <CellStack
          primary={formatLeaveRange(row.startsOn, row.endsOn)}
          secondary={row.status === 'revoked' && row.revokedByName ? `Ended by ${row.revokedByName}` : undefined}
        />
      ),
    },
    {
      key: 'status',
      header: 'Status',
      width: '8rem',
      render: (row) => <Tag tone={STATUS_TONE[row.status]}>{DELEGATION_STATUS_LABELS[row.status]}</Tag>,
    },
    {
      key: 'actions',
      header: '',
      width: '7rem',
      align: 'end',
      render: (row) =>
        // Only the person who named a stand-in ends it, and only before it has run its course.
        row.direction === 'given' && (row.status === 'active' || row.status === 'upcoming') ? (
          <CellActions>
            <button
              type="button"
              className="btn btn--outline btn--sm"
              disabled={ending === row.id}
              aria-busy={ending === row.id || undefined}
              onClick={() => void end(row)}
            >
              {ending === row.id ? <ButtonSpinner /> : null}
              End
            </button>
          </CellActions>
        ) : null,
    },
  ];

  return (
    <section className="mhr-section" aria-labelledby={`${uid}-title`}>
      <div className="tc-panel-head">
        <h3 className="tc-section-title" id={`${uid}-title`} style={{ margin: 0 }}>
          My stand-in
        </h3>
        {canName ? (
          <button type="button" className="btn btn--outline btn--sm" onClick={() => setNaming(true)}>
            <Icon name="add" size={15} />
            Name a stand-in
          </button>
        ) : null}
      </div>
      <p className="tc-section-hint">
        Going on leave? Name someone to decide your approvals while you are away. They see them in their own
        approvals, and you get them back when it ends.
      </p>

      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}
      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      {list.error ? <LoadError message={list.error} onRetry={list.reload} /> : null}

      {list.data === null ? (
        list.loading ? <LoaderBlock label="Loading your stand-ins…" minHeight="6rem" /> : null
      ) : list.data.total === 0 ? (
        <p className="tc-muted">No stand-ins, yours or for anyone else.</p>
      ) : (
        <LoadingOverlay busy={list.loading}>
          <DataTable columns={columns} rows={list.data.items} rowKey={(row) => row.id} minWidth="44rem" caption="Stand-ins" />
          {list.data.total > list.data.pageSize ? (
            <Pager
              page={list.data.page}
              totalPages={pagesIn(list.data)}
              total={list.data.total}
              noun="stand-in"
              busy={list.loading}
              onChange={setPage}
            />
          ) : null}
        </LoadingOverlay>
      )}

      {naming ? (
        <NameStandInDialog
          onClose={() => setNaming(false)}
          onNamed={(delegation) => {
            setNaming(false);
            setNotice(
              `${delegation.delegateName} stands in for you ${
                delegation.startsOn === delegation.endsOn
                  ? `on ${formatCalendarDay(delegation.startsOn)}`
                  : `from ${formatCalendarDay(delegation.startsOn)} to ${formatCalendarDay(delegation.endsOn)}`
              }.`,
            );
            if (page === 1) list.reload();
            else setPage(1);
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </section>
  );
}

/* -------------------------------------------------------------------------- */

type Field = 'delegateAccountId' | 'startsOn' | 'endsOn' | 'reason';

function NameStandInDialog({
  onClose,
  onNamed,
  onUnauthorized,
}: {
  onClose: () => void;
  onNamed: (delegation: Delegation) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const [today] = useState(todayIso);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const [person, setPerson] = useState<AccountChoice | null>(null);
  const [startsOn, setStartsOn] = useState(today);
  const [endsOn, setEndsOn] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const clear = (field: Field) => setErrors((current) => ({ ...current, [field]: undefined }));
  const endMax = isIsoDate(startsOn) ? addDaysToIsoDate(startsOn, MAX_STAND_IN_DAYS - 1) : undefined;

  const submit = async () => {
    const found: Partial<Record<Field, string>> = {};
    if (!person) found.delegateAccountId = 'Choose who stands in for you.';
    if (!isIsoDate(startsOn)) found.startsOn = 'Choose the first day.';
    else if (startsOn < today) found.startsOn = 'Choose today or a later day.';
    if (!isIsoDate(endsOn)) found.endsOn = 'Choose the last day.';
    else if (isIsoDate(startsOn) && endsOn < startsOn) found.endsOn = 'Choose a day on or after the first day.';
    else if (endMax && endsOn > endMax) found.endsOn = `At most ${MAX_STAND_IN_DAYS} days.`;
    if (Object.keys(found).length > 0 || !person) {
      setErrors(found);
      setError(null);
      return;
    }

    setBusy(true);
    setError(null);
    setErrors({});
    try {
      const delegation = await approvalsApi.createDelegation({
        delegateAccountId: person.accountId,
        startsOn,
        endsOn,
        reason: reason.trim() ? reason.trim() : null,
      });
      onNamed(delegation);
    } catch (caught) {
      if (caught instanceof ApiError) setErrors(caught.fieldErrors as Partial<Record<Field, string>>);
      // An overlap with a stand-in already named comes back as a conflict, in words.
      const message = readFailure(caught, onUnauthorized, 'The stand-in could not be saved. Please try again.');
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

  return (
    <HrDialog
      title="Name a stand-in"
      eyebrow="Approvals"
      sub="They decide the requests that would come to you, for these dates only."
      onClose={onClose}
      initialFocus={searchRef}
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

          <PersonPicker
            value={person}
            onChange={(next) => {
              setPerson(next);
              clear('delegateAccountId');
            }}
            error={errors.delegateAccountId ?? null}
            disabled={busy}
            inputRef={searchRef}
            onUnauthorized={onUnauthorized}
          />

          <div className="tc-form__grid">
            <div className={`field${errors.startsOn ? ' field--invalid' : ''}`}>
              <label className="field__label" htmlFor={id('from')}>
                From
              </label>
              <input
                id={id('from')}
                className="input"
                type="date"
                value={startsOn}
                min={today}
                disabled={busy}
                aria-invalid={errors.startsOn ? true : undefined}
                onChange={(event) => {
                  setStartsOn(event.target.value);
                  clear('startsOn');
                }}
              />
              {fieldError('startsOn')}
            </div>
            <div className={`field${errors.endsOn ? ' field--invalid' : ''}`}>
              <label className="field__label" htmlFor={id('to')}>
                To
              </label>
              <input
                id={id('to')}
                className="input"
                type="date"
                value={endsOn}
                min={isIsoDate(startsOn) ? startsOn : today}
                max={endMax}
                disabled={busy}
                aria-invalid={errors.endsOn ? true : undefined}
                onChange={(event) => {
                  setEndsOn(event.target.value);
                  clear('endsOn');
                }}
              />
              {errors.endsOn ? fieldError('endsOn') : <p className="field__hint">Up to {MAX_STAND_IN_DAYS} days.</p>}
            </div>
          </div>

          <div className="field">
            <label className="field__label" htmlFor={id('reason')}>
              Reason (optional)
            </label>
            <input
              id={id('reason')}
              className="input"
              value={reason}
              maxLength={300}
              disabled={busy}
              placeholder="For example: on leave"
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
        </div>

        <div className="tc-dialog__foot">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy} aria-busy={busy || undefined}>
            {busy ? <ButtonSpinner /> : null}
            Save
          </button>
        </div>
      </form>
    </HrDialog>
  );
}

/* -------------------------------------------------------------------------- */

/** Search for a person by name, email or employee code, a page of matches at a time. */
function PersonPicker({
  value,
  onChange,
  error,
  disabled,
  inputRef,
  onUnauthorized,
}: {
  value: AccountChoice | null;
  onChange: (next: AccountChoice | null) => void;
  error: string | null;
  disabled: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<Page<AccountChoice> | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(text.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [text]);

  useEffect(() => {
    if (value) return undefined;
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    approvalsApi
      .people({ q: query || undefined, page, pageSize: PEOPLE_PAGE_SIZE }, controller.signal)
      .then((next) => setResult(next))
      .catch((caught: unknown) => {
        if (isAbort(caught)) return;
        setLoadError(readFailure(caught, onUnauthorized, 'Could not search for people.'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [query, page, value, onUnauthorized]);

  if (value) {
    return (
      <div className="field">
        <span className="field__label">Stand-in</span>
        <div className="mhr-picked">
          <CellStack primary={value.name} secondary={[value.email, value.employeeCode].filter(Boolean).join(' · ')} />
          <button type="button" className="btn btn--ghost btn--sm" disabled={disabled} onClick={() => onChange(null)}>
            Change
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={`field${error ? ' field--invalid' : ''}`}>
      <label className="field__label" htmlFor={`${uid}-search`}>
        Stand-in
        <span className="field__required" aria-hidden="true">
          *
        </span>
      </label>
      <input
        ref={inputRef}
        id={`${uid}-search`}
        className="input"
        type="search"
        value={text}
        disabled={disabled}
        placeholder="Search by name, email or employee code"
        aria-invalid={error ? true : undefined}
        aria-controls={`${uid}-results`}
        onChange={(event) => setText(event.target.value)}
      />
      {error ? (
        <p className="field__error" role="alert">
          {error}
        </p>
      ) : null}
      <div id={`${uid}-results`} className="mhr-people" aria-live="polite">
        {loadError ? (
          <p className="field__error">{loadError}</p>
        ) : result === null ? (
          loading ? <Loader inline size="sm" label="Searching…" /> : null
        ) : result.items.length === 0 ? (
          <p className="tc-muted">Nobody matches.</p>
        ) : (
          <>
            <ul className="mhr-people__list">
              {result.items.map((choice) => (
                <li key={choice.accountId}>
                  <button type="button" className="mhr-people__option" disabled={disabled} onClick={() => onChange(choice)}>
                    <span className="mhr-people__name">{choice.name}</span>
                    <span className="mhr-people__meta">
                      {[choice.email, choice.employeeCode].filter(Boolean).join(' · ')}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {result.total > result.pageSize ? (
              <div className="mhr-people__pager">
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={page <= 1 || loading}
                  onClick={() => setPage((value) => Math.max(1, value - 1))}
                >
                  <Icon name="arrowLeft" size={14} />
                  Previous
                </button>
                <span className="tc-muted">
                  Page {result.page} of {pagesIn(result)}
                </span>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={page >= pagesIn(result) || loading}
                  onClick={() => setPage((value) => value + 1)}
                >
                  Next
                  <Icon name="arrowRight" size={14} />
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
