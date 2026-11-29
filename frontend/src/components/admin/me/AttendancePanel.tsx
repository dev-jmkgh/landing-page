'use client';

import { useCallback, useId, useState } from 'react';
import { CellActions, CellStack, DataTable, type Column } from '@/components/admin/DataTable';
import { LoaderBlock, LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import {
  ATTENDANCE_STATUS_LABELS,
  DAY_STATUS_LABELS,
  WEEKDAYS,
  WEEKDAY_LONG,
  WEEKDAY_SHORT,
  formatMonth,
  minutesAsHours,
  shiftMonth,
} from '@/lib/hr';
import { formatCalendarDay } from '@/lib/hrLeave';
import { formatDateTime, formatTime } from '@/lib/telecalling';
import {
  pagesIn,
  selfServiceApi,
  type CalendarDay,
  type CalendarDayStatus,
  type Regularisation,
  type TodayResult,
} from '@/lib/selfService';
import { EmptyPanel, Pager } from '../telecalling/shared';
import { ApprovalProgress } from './ApprovalProgress';
import { CorrectionDialog } from './CorrectionDialog';
import {
  AddedBy,
  DecisionTag,
  HrDialog,
  LoadError,
  clockText,
  decisionLine,
  readUrlParam,
  useLoad,
  useUrlParam,
} from './shared';

/**
 * The employee's attendance, read-only: today, a month as a calendar, and the corrections
 * they have asked for — with the form to ask for one. Checking in and out happens on the
 * phone, where the location proves it.
 */

const PAGE_SIZE = 10;

const SUMMARY_ORDER: CalendarDayStatus[] = [
  'checked_in',
  'checked_out',
  'yet_to_check_in',
  'present',
  'late',
  'half_day',
  'on_leave',
  'absent',
  'holiday',
  'weekly_off',
  'untracked',
  'not_employed',
  'upcoming',
];

const HALF_DAY_SUFFIX = { none: '', first_half: ' · first half', second_half: ' · second half' } as const;

function dayDetail(day: CalendarDay): string[] {
  const lines: string[] = [];
  if (day.attendance?.checkedInAt) {
    const out = day.attendance.checkedOutAt ? formatTime(day.attendance.checkedOutAt) : 'now';
    lines.push(`${formatTime(day.attendance.checkedInAt)} – ${out}`);
  }
  if (day.leave) lines.push(`${day.leave.typeName}${HALF_DAY_SUFFIX[day.leave.halfDay]}`);
  if (day.holiday) lines.push(day.holiday.isOptional ? `${day.holiday.name} (optional)` : day.holiday.name);
  if (day.pendingLeave) lines.push(`Asked for ${day.pendingLeave.typeName}`);
  if (day.attendance?.missingPunch) lines.push('Check-out missing');
  return lines;
}

function isMonth(value: string | null): value is string {
  return value !== null && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

function isIsoDay(value: string | null): value is string {
  return value !== null && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function AttendancePanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [month, setMonth] = useState<string | undefined>(() => {
    const value = readUrlParam('month');
    return isMonth(value) ? value : undefined;
  });
  const [page, setPage] = useState(() => Math.max(1, Number(readUrlParam('page')) || 1));
  // `?correct=2026-11-20` opens the form for that day (from Home's missing check-out).
  const [raising, setRaising] = useState<{ date: string | null } | null>(() => {
    const value = readUrlParam('correct');
    return isIsoDay(value) ? { date: value } : null;
  });
  const [notice, setNotice] = useState<string | null>(null);
  const [progressFor, setProgressFor] = useState<Regularisation | null>(null);

  useUrlParam('month', month ?? null);
  useUrlParam('page', page > 1 ? String(page) : null);
  useUrlParam('correct', raising?.date ?? null);

  const todayLoader = useCallback((signal: AbortSignal) => selfServiceApi.attendance.today(signal), []);
  const today = useLoad(todayLoader, onUnauthorized, 'Could not load today.');

  const calendarLoader = useCallback(
    (signal: AbortSignal) => selfServiceApi.attendance.calendar(month, signal),
    [month],
  );
  const calendar = useLoad(calendarLoader, onUnauthorized, 'Could not load the calendar.');

  const correctionsLoader = useCallback(
    (signal: AbortSignal) => selfServiceApi.attendance.corrections({ page, pageSize: PAGE_SIZE }, signal),
    [page],
  );
  const corrections = useLoad(correctionsLoader, onUnauthorized, 'Could not load your corrections.');

  const columns: Column<Regularisation>[] = [
    {
      key: 'day',
      header: 'Day',
      width: '11rem',
      render: (row) => (
        <CellStack primary={formatCalendarDay(row.workDate)}>
          <AddedBy via={row.createdVia} name={row.createdByName} />
        </CellStack>
      ),
    },
    {
      key: 'asked',
      header: 'Asked for',
      width: '11rem',
      render: (row) => (
        <CellStack
          primary={row.requestedCheckInAt ? `In ${formatTime(row.requestedCheckInAt)}` : 'In: no change'}
          secondary={row.requestedCheckOutAt ? `Out ${formatTime(row.requestedCheckOutAt)}` : 'Out: no change'}
        />
      ),
    },
    { key: 'reason', header: 'Reason', render: (row) => <span className="tc-note">{row.reason}</span> },
    {
      key: 'status',
      header: 'Status',
      width: '12rem',
      render: (row) => (
        <CellStack primary={<DecisionTag status={row.status} />} secondary={decisionLine(row, formatDateTime) ?? undefined}>
          {row.reviewNote ? <span className="tc-muted">“{row.reviewNote}”</span> : null}
        </CellStack>
      ),
    },
    {
      key: 'actions',
      header: '',
      width: '7rem',
      align: 'end',
      render: (row) => (
        <CellActions>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setProgressFor(row)}>
            Progress
          </button>
        </CellActions>
      ),
    },
  ];

  return (
    <div className="mhr">
      <TodayCard state={today} />

      <section className="mhr-section" aria-labelledby="mhr-calendar-title">
        <div className="tc-panel-head">
          <h3 className="tc-section-title" id="mhr-calendar-title" style={{ margin: 0 }}>
            {calendar.data ? formatMonth(calendar.data.month) : 'This month'}
          </h3>
          <MonthSwitcher
            month={calendar.data?.month ?? month ?? null}
            busy={calendar.loading}
            onChange={(next) => setMonth(next)}
            onThisMonth={month !== undefined ? () => setMonth(undefined) : undefined}
          />
        </div>
        {calendar.error ? <LoadError message={calendar.error} onRetry={calendar.reload} /> : null}
        {calendar.data === null ? (
          calendar.loading ? <LoaderBlock label="Loading the calendar…" minHeight="20rem" /> : null
        ) : (
          <LoadingOverlay busy={calendar.loading}>
            <MonthCalendar days={calendar.data.days} month={calendar.data.month} />
          </LoadingOverlay>
        )}
      </section>

      <section className="mhr-section" aria-labelledby="mhr-corrections-title">
        <div className="tc-panel-head">
          <h3 className="tc-section-title" id="mhr-corrections-title" style={{ margin: 0 }}>
            Corrections
          </h3>
          <button type="button" className="btn btn--primary btn--sm" onClick={() => setRaising({ date: null })}>
            <Icon name="add" size={15} />
            Ask for a correction
          </button>
        </div>
        <p className="tc-section-hint">
          Missed a check-out, or the times are wrong? Ask for a correction and say what really happened.
        </p>

        {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}
        {corrections.error ? <LoadError message={corrections.error} onRetry={corrections.reload} /> : null}

        {corrections.data === null ? (
          corrections.loading ? <LoaderBlock label="Loading your corrections…" minHeight="8rem" /> : null
        ) : corrections.data.total === 0 ? (
          <EmptyPanel title="No corrections yet" message="When you ask for a correction, it shows here with its decision." />
        ) : (
          <LoadingOverlay busy={corrections.loading}>
            <DataTable
              columns={columns}
              rows={corrections.data.items}
              rowKey={(row) => row.id}
              minWidth="56rem"
              caption="Your attendance corrections"
            />
            <Pager
              page={corrections.data.page}
              totalPages={pagesIn(corrections.data)}
              total={corrections.data.total}
              noun="correction"
              busy={corrections.loading}
              onChange={setPage}
            />
          </LoadingOverlay>
        )}
      </section>

      {raising ? (
        <CorrectionDialog
          initialDate={raising.date}
          onClose={() => setRaising(null)}
          onRaised={(request) => {
            setRaising(null);
            setNotice(`Sent. Your correction for ${formatCalendarDay(request.workDate)} is waiting for a decision.`);
            if (page === 1) corrections.reload();
            else setPage(1);
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}

      {progressFor ? (
        <HrDialog
          title={`Correction for ${formatCalendarDay(progressFor.workDate)}`}
          eyebrow="Attendance correction"
          onClose={() => setProgressFor(null)}
        >
          <div className="tc-dialog__body">
            <ApprovalProgress recordType="regularisation" recordId={progressFor.id} onUnauthorized={onUnauthorized} />
          </div>
          <div className="tc-dialog__foot">
            <button type="button" className="btn btn--outline" onClick={() => setProgressFor(null)}>
              Close
            </button>
          </div>
        </HrDialog>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */

function TodayCard({ state }: { state: { data: TodayResult | null; loading: boolean; error: string | null; reload: () => void } }) {
  const uid = useId();
  const day = state.data?.day ?? null;
  const assignment = state.data?.assignment ?? null;

  let status = 'Not checked in yet';
  if (day?.liveStatus === 'checked_in') status = `Checked in since ${formatTime(day.openSessionStartedAt ?? day.checkedInAt)}`;
  else if (day?.liveStatus === 'checked_out') status = `Checked out at ${formatTime(day.checkedOutAt)}`;
  else if (day) status = ATTENDANCE_STATUS_LABELS[day.status];

  return (
    <section className="tc-card hrl-card" aria-labelledby={`${uid}-title`}>
      <div className="hrl-card__head">
        <h3 className="hrl-card__title" id={`${uid}-title`}>
          Today
        </h3>
      </div>
      {state.error ? <LoadError message={state.error} onRetry={state.reload} /> : null}
      {state.data === null ? (
        state.loading ? <LoaderBlock label="Loading today…" minHeight="6rem" /> : null
      ) : (
        <>
          <dl className="tc-facts">
            <dt>Now</dt>
            <dd>{status}</dd>
            {day ? (
              <>
                <dt>First in</dt>
                <dd>{day.checkedInAt ? formatTime(day.checkedInAt) : '—'}</dd>
                <dt>Last out</dt>
                <dd>{day.checkedOutAt ? formatTime(day.checkedOutAt) : '—'}</dd>
                <dt>Worked</dt>
                <dd>{day.workedMinutes !== null ? minutesAsHours(day.workedMinutes) : 'Still going'}</dd>
                {day.breakMinutes > 0 ? (
                  <>
                    <dt>Breaks</dt>
                    <dd>{minutesAsHours(day.breakMinutes)}</dd>
                  </>
                ) : null}
              </>
            ) : null}
            <dt>Shift</dt>
            <dd>
              {assignment?.shift
                ? `${assignment.shift.name}, ${clockText(assignment.shift.startsAt)} – ${clockText(assignment.shift.endsAt)}`
                : 'None set'}
            </dd>
            {assignment?.dayOverride ? (
              <>
                <dt>Today</dt>
                <dd>{assignment.dayOverride === 'wfh' ? 'Working from home' : 'Field work'}</dd>
              </>
            ) : null}
          </dl>
          {state.data.missingPunch ? (
            <FormAlert variant="info">
              Your check-out is missing on {formatCalendarDay(state.data.missingPunch.workDate)}. Ask for a correction
              below so that day&apos;s hours count.
            </FormAlert>
          ) : null}
          <p className="mhr-phone-note">
            <Icon name="phone" size={15} />
            Check in and out on the JMK HR app on your phone.
          </p>
        </>
      )}
    </section>
  );
}

function MonthSwitcher({
  month,
  busy,
  onChange,
  onThisMonth,
}: {
  month: string | null;
  busy: boolean;
  onChange: (next: string) => void;
  onThisMonth?: () => void;
}) {
  const uid = useId();
  return (
    <div className="hrp-month" role="group" aria-label="Month">
      <button
        type="button"
        className="btn btn--outline btn--sm"
        onClick={() => month && onChange(shiftMonth(month, -1))}
        disabled={!month || busy}
        aria-label={month ? `Previous month, ${formatMonth(shiftMonth(month, -1))}` : 'Previous month'}
      >
        <Icon name="arrowLeft" size={15} />
      </button>
      <label className="sr-only" htmlFor={`${uid}-month`}>
        Month
      </label>
      <input
        id={`${uid}-month`}
        className="input hrp-month__input"
        type="month"
        value={month ?? ''}
        onChange={(event) => {
          if (isMonth(event.target.value)) onChange(event.target.value);
        }}
      />
      <button
        type="button"
        className="btn btn--outline btn--sm"
        onClick={() => month && onChange(shiftMonth(month, 1))}
        disabled={!month || busy}
        aria-label={month ? `Next month, ${formatMonth(shiftMonth(month, 1))}` : 'Next month'}
      >
        <Icon name="arrowRight" size={15} />
      </button>
      {onThisMonth ? (
        <button type="button" className="btn btn--ghost btn--sm" onClick={onThisMonth}>
          This month
        </button>
      ) : null}
    </div>
  );
}

function MonthCalendar({ days, month }: { days: CalendarDay[]; month: string }) {
  const counts = new Map<CalendarDayStatus, number>();
  for (const day of days) counts.set(day.status, (counts.get(day.status) ?? 0) + 1);

  // The month as weeks, Sunday first, padded to whole weeks.
  const weeks: (CalendarDay | null)[][] = [];
  const first = days[0];
  if (first) {
    const cells: (CalendarDay | null)[] = [...Array.from({ length: WEEKDAYS.indexOf(first.weekday) }, () => null), ...days];
    while (cells.length % 7 !== 0) cells.push(null);
    for (let index = 0; index < cells.length; index += 7) weeks.push(cells.slice(index, index + 7));
  }

  return (
    <>
      <ul className="hrp-cal-summary" aria-label={`Totals for ${formatMonth(month)}`}>
        {SUMMARY_ORDER.filter((status) => (counts.get(status) ?? 0) > 0).map((status) => (
          <li key={status} className="hrp-cal-summary__item" data-status={status}>
            <span className="hrp-cal-summary__value">{counts.get(status)}</span>
            <span className="hrp-cal-summary__label">{DAY_STATUS_LABELS[status]}</span>
          </li>
        ))}
      </ul>

      <div className="hrp-cal-wrap">
        <table className="hrp-cal">
          <caption className="sr-only">Your days in {formatMonth(month)}</caption>
          <thead>
            <tr>
              {WEEKDAYS.map((weekday) => (
                <th key={weekday} scope="col">
                  <abbr title={WEEKDAY_LONG[weekday]}>{WEEKDAY_SHORT[weekday]}</abbr>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {weeks.map((week, index) => (
              <tr key={index}>
                {week.map((day, cell) =>
                  day ? (
                    <td
                      key={day.date}
                      className="hrp-cal__cell"
                      data-status={day.status}
                      data-today={day.isToday ? 'true' : undefined}
                    >
                      <span className="hrp-cal__num">
                        {Number(day.date.slice(8, 10))}
                        {day.isToday ? <span className="sr-only"> (today)</span> : null}
                      </span>
                      <span className="hrp-cal__status">{DAY_STATUS_LABELS[day.status]}</span>
                      {dayDetail(day).map((line) => (
                        <span key={line} className="hrp-cal__meta">
                          {line}
                        </span>
                      ))}
                    </td>
                  ) : (
                    <td key={`blank-${cell}`} className="hrp-cal__cell hrp-cal__cell--blank" aria-hidden="true" />
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="tc-muted hrp-caption">Times are India time (IST).</p>
    </>
  );
}
