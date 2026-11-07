import { execute, query, queryOne, type RowDataPacket } from '../../../db/pool';
import { logger } from '../../../utils/logger';
import { addDays, calendarForUsers, companyToday, monthBounds, payrollSplit } from '../calendar/calendar.service';
import type { HrEmploymentStatus } from '../hr.schema';
import { findAccrualType, insertLedgerEntry } from './leave.repository';

/**
 * Earned Leave's monthly credit (migration 039).
 *
 * THE RULE, as the client gave it:
 *
 *   - 1 day for each calendar month worked with no loss of pay, credited on the 1st of the
 *     next month by the scheduler;
 *   - nothing while on probation — credit starts with the first month that begins on or
 *     after the confirmation date;
 *   - nothing from the month the notice period starts in.
 *
 * "No loss of pay" is payroll's own measure, read from the same calendar: a month earns its
 * day only if `payrollSplit` finds no unpaid leave and no absence on any day of it — so an
 * absence, a half day short, or Earned Leave approved past the balance all cost the month.
 * And the person must have been employed the whole month: a month joined or left part-way
 * is not a full month worked.
 *
 * IDEMPOTENT. A month's credit has a unique key (user, type, month), and every month that
 * has been run is recorded in `hr_leave_credit_runs`, so the scheduler running it twice, two
 * servers running it at once, or a rerun by hand changes nothing.
 */

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** `2026-10` → `October 2026`. */
export function monthName(period: string): string {
  const [year, month] = period.split('-');
  return `${MONTH_NAMES[Number(month) - 1] ?? month} ${year}`;
}

/** The month before the one `date` falls in, as `YYYY-MM`. */
export function previousPeriod(date: string): string {
  return addDays(`${date.slice(0, 7)}-01`, -1).slice(0, 7);
}

/** How many people's calendars are read at once — the scheduler's batch size. */
const BATCH = 200;

interface CandidateRow extends RowDataPacket {
  id: number;
  employment_status: HrEmploymentStatus;
  confirmed_on: string | null;
  notice_from: string | null;
}

export type SkipReason = 'probation' | 'not_confirmed' | 'notice' | 'exited' | 'part_month' | 'loss_of_pay';

export type CreditOutcome = {
  period: string;
  /** Employees considered: active, approved, not deleted. */
  considered: number;
  /** Credits written now. A month already credited to someone counts in `alreadyCredited`. */
  credited: number;
  alreadyCredited: number;
  skipped: Record<SkipReason, number>;
};

/**
 * Whether the person's STATUS lets the month earn, judged by the dates that say where they
 * were then (confirmation, notice) rather than only where they are now.
 */
function statusBar(row: CandidateRow, start: string, end: string): SkipReason | null {
  switch (row.employment_status) {
    case 'probation':
      return 'probation';
    case 'exited':
      return 'exited';
    case 'notice_period':
      // On notice with no start recorded: assume the whole month was.
      if (!row.notice_from || row.notice_from <= end) return 'notice';
      break;
    case 'active':
      break;
  }
  // Confirmed part-way through the month: credit starts with the next one.
  if (row.confirmed_on && row.confirmed_on > start) return 'not_confirmed';
  return null;
}

/**
 * Credits one month. `period` is `YYYY-MM` and must have ended.
 *
 * Employees are read in batches of 200: one calendar read (five queries) per batch, not per
 * person, so a company of a thousand is a few seconds' work once a month.
 */
export async function creditMonth(period: string, options: { userIds?: number[] } = {}): Promise<CreditOutcome> {
  const { start, end } = monthBounds(period);
  if (end >= companyToday()) throw new Error(`Earned Leave for ${period} cannot be credited before the month is over.`);

  const outcome: CreditOutcome = {
    period,
    considered: 0,
    credited: 0,
    alreadyCredited: 0,
    skipped: { probation: 0, not_confirmed: 0, notice: 0, exited: 0, part_month: 0, loss_of_pay: 0 },
  };

  const type = await findAccrualType();
  if (!type || !type.isActive) {
    logger.info('Earned Leave credit skipped: no active monthly-accrual leave type', { period });
    return outcome;
  }

  // Integers by construction (callers pass ids from rows or the e2e harness).
  const only = options.userIds
    ? `AND u.id IN (${options.userIds.map((id) => Number(id)).filter(Number.isInteger).join(',') || '0'})`
    : '';

  let afterId = 0;
  for (;;) {
    // Keyset paging by id: a page is never skipped or repeated if accounts change meanwhile.
    const rows = await query<CandidateRow>(
      `SELECT u.id, u.employment_status,
              DATE_FORMAT(u.confirmed_on, '%Y-%m-%d') AS confirmed_on,
              DATE_FORMAT(u.notice_from, '%Y-%m-%d')  AS notice_from
         FROM hr_users u
        WHERE u.is_active = 1 AND u.approval_status = 'approved' AND u.deleted_at IS NULL
          AND u.id > ? ${only}
        ORDER BY u.id ASC
        LIMIT ${BATCH}`,
      [afterId],
    );
    if (rows.length === 0) break;
    afterId = rows[rows.length - 1]!.id;
    outcome.considered += rows.length;

    const eligible: number[] = [];
    for (const row of rows) {
      const bar = statusBar(row, start, end);
      if (bar) outcome.skipped[bar] += 1;
      else eligible.push(row.id);
    }
    if (eligible.length === 0) continue;

    // Payroll's measure: `today` past the month, so every day of it is judged as over.
    const calendars = await calendarForUsers(eligible, start, end, { today: addDays(end, 1) });

    for (const userId of eligible) {
      const days = calendars.get(userId) ?? [];
      let unemployed = 0;
      let lossOfPay = 0;
      for (const day of days) {
        const split = payrollSplit(day, null);
        unemployed += split.unemployed;
        lossOfPay += split.unpaidLeave + split.absent;
      }
      if (days.length === 0 || unemployed > 0) {
        outcome.skipped.part_month += 1;
        continue;
      }
      if (lossOfPay > 0) {
        outcome.skipped.loss_of_pay += 1;
        continue;
      }

      const written = await insertLedgerEntry(null, {
        userId,
        leaveTypeId: type.id,
        entryDate: addDays(end, 1),
        kind: 'credit',
        days: 1,
        period,
        note: `Earned for ${monthName(period)}`,
        createdByName: null,
      });
      if (written) outcome.credited += 1;
      else outcome.alreadyCredited += 1;
    }
  }

  logger.info('Earned Leave credited', { ...outcome });
  return outcome;
}

/**
 * The scheduler's job: credit last month, once. Returns the outcome when it ran, or null
 * when last month was already done (every tick but the first one of the month).
 *
 * The run is recorded AFTER the credits, so a tick that dies part-way leaves the month
 * unrecorded and the next tick finishes it — the credits already written are kept by their
 * unique key.
 */
export async function creditLastMonthOnce(now: Date = new Date()): Promise<CreditOutcome | null> {
  const period = previousPeriod(companyToday(now));
  const done = await queryOne<RowDataPacket & { period: string }>(
    'SELECT period FROM hr_leave_credit_runs WHERE period = ? LIMIT 1',
    [period],
  );
  if (done) return null;

  const outcome = await creditMonth(period);
  const skipped = Object.values(outcome.skipped).reduce((sum, count) => sum + count, 0);
  await execute(
    `INSERT INTO hr_leave_credit_runs (period, ran_at, credited, skipped)
     VALUES (?, UTC_TIMESTAMP(), ?, ?)
     ON DUPLICATE KEY UPDATE period = period`,
    [period, outcome.credited, skipped],
  );
  return outcome;
}
