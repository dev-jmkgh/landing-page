import { withTransaction } from '../../../db/pool';
import { HttpError, badRequest, notFound } from '../../../utils/httpError';
import { logger } from '../../../utils/logger';
import type { Reviewer } from '../attendance/regularisation.service';
import {
  companyToday,
  countLeaveDays,
  daysBetween,
  leaveWorkingDates,
  type HalfDay,
  type LeaveDayCount,
} from '../calendar/calendar.service';
import { notifyHr } from '../notifications/hrNotifications.repository';
import type { Creator } from '../onBehalf';
import { getHrSettings } from '../settings/hrSettings';
import { compOffUseBy, earns, freeCompOffDays, workedOffDay, type WorkedOffDay } from './compOff.service';
import {
  allocationsFor,
  claimedCompOffDays,
  debitFor,
  findLeaveType,
  findOverlap,
  findRequestByClientKey,
  findRequestRow,
  insertLedgerEntry,
  insertRequest,
  ledgerTotals,
  listLeaveTypes,
  lockEmployee,
  markApproved,
  markCancelled,
  markDecision,
  nextApprovedRow,
  countPendingRequests,
  pendingDaysFor,
  roundDays,
  toLeaveRequest,
  usageFor,
  type Db,
  type LeaveRequestRow,
} from './leave.repository';
import {
  LEAVE_RULES,
  type ApprovalPreview,
  type LeaveBalanceWithAllocation,
  type LeaveRequest,
  type LeaveType,
} from './leave.schema';

/**
 * Leave: balances, applying, deciding and withdrawing.
 *
 * THE BALANCE IS DERIVED, NEVER STORED (migration 028). Entitlement — the person's
 * allocation for the year, else the type's annual quota — minus approved days, minus
 * pending days, computed whenever it is asked for. A cancelled or re-decided request
 * therefore cannot leave a balance that disagrees with the requests behind it.
 *
 * EARNED LEAVE IS THE EXCEPTION (migration 039): a running ledger of monthly credits,
 * debits for approved paid days, reversals and adjustments, carried forward. Only the
 * admin portal sees it. An application is never refused for want of balance — HR approves
 * it, and the days the balance does not cover are loss of pay.
 *
 * WHO DECIDES. Leave of every kind (Earned Leave, compensatory leave) is decided by HR on
 * the admin portal, which may change the dates or the paid days on approval. Team managers
 * decide work from home and field work in the app, and see their team's leave.
 *
 * THE DAY COUNT COMES FROM THE CALENDAR. `countLeaveDays` is the same classifier the
 * attendance month view and payroll use, so a request, a payslip and a report can never
 * disagree about whether the 14th was a working day.
 *
 * Refusals are thrown as `HttpError`s with copy written for the employee — they render
 * verbatim in the app.
 */

/* -------------------------------------------------------------------------- */
/* Copy helpers                                                                */
/* -------------------------------------------------------------------------- */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2026-10-19` → `19 Oct 2026`. Built by hand: the server's locale is not the reader's. */
export function humanDate(date: string): string {
  const [year, month, day] = date.split('-');
  return `${Number(day)} ${MONTHS[Number(month) - 1] ?? month} ${year}`;
}

export function humanRange(start: string, end: string): string {
  return start === end ? humanDate(start) : `${humanDate(start)} – ${humanDate(end)}`;
}

/** `1` → `1 day`, `0.5` → `0.5 days`, `2` → `2 days`. */
export function dayCount(days: number): string {
  const value = roundDays(days);
  const text = Number.isInteger(value) ? String(value) : value.toFixed(1);
  return `${text} ${value === 1 ? 'day' : 'days'}`;
}

function halfLabel(halfDay: HalfDay): string {
  return halfDay === 'first_half' ? ' (first half)' : halfDay === 'second_half' ? ' (second half)' : '';
}

/** `450` → `7h 30m`, `480` → `8h`. */
function hoursText(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** ` for working on 5 Oct 2026`, for a compensatory leave's notifications. */
function earnedLabel(earnedOn: string | null): string {
  return earnedOn ? ` for working on ${humanDate(earnedOn)}` : '';
}

/* -------------------------------------------------------------------------- */
/* Balances                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The entitlement that applies, or null for an untracked type.
 *
 * Only real leave has a balance. Work from home and field work are arrangements, not
 * time off, and are never counted against anything — whatever quota a type row carries.
 */
function entitlementFor(type: LeaveType, allocation: { days: number } | undefined): number | null {
  if (type.kind !== 'leave') return null;
  if (allocation) return allocation.days;
  return type.annualQuota;
}

/**
 * COMPENSATORY LEAVE HAS NO QUOTA. Its `available` is the worked weekly offs and holidays
 * still free to use (`freeCompOffDays`); `used` and `pending` are the year's requests like
 * any type's; and `entitled` is the three together — every day earned that is used,
 * asked for, or still usable — so `entitled - used - pending = available` holds for it
 * as it does for every other balance.
 */
async function computeBalances(
  userId: number,
  year: number,
  types: LeaveType[],
  db?: Db,
): Promise<LeaveBalanceWithAllocation[]> {
  const allocations = await allocationsFor(userId, year, db);
  const usage = await usageFor(userId, year, db);
  const free = types.some((type) => type.isCompOff) ? (await freeCompOffDays(userId, db)).length : 0;
  const accrual = types.find((type) => type.monthlyAccrual);
  const ledger = accrual ? await ledgerTotals(db, userId, accrual.id) : null;
  const pendingAccrual = accrual ? await pendingDaysFor(db, userId, accrual.id) : 0;

  return types.map((type) => {
    // Earned Leave: the ledger, carried forward — not the year's (see LeaveBalance).
    if (type.monthlyAccrual && ledger) {
      return {
        leaveType: type,
        year,
        tracked: true,
        entitled: ledger.credited,
        used: ledger.used,
        pending: pendingAccrual,
        available: ledger.balance,
        allocation: null,
      };
    }
    if (type.isCompOff) {
      const { used, pending } = usage.get(type.id) ?? { used: 0, pending: 0 };
      return {
        leaveType: type,
        year,
        tracked: true,
        entitled: roundDays(used + pending + free),
        used,
        pending,
        available: free,
        allocation: null,
      };
    }
    const allocation = type.kind === 'leave' ? allocations.get(type.id) : undefined;
    const entitled = entitlementFor(type, allocation);
    const { used, pending } = usage.get(type.id) ?? { used: 0, pending: 0 };
    const tracked = entitled !== null;
    return {
      leaveType: type,
      year,
      tracked,
      entitled,
      used,
      pending,
      // May be negative if HR lowered an allocation below what was already approved.
      // That is the truth about the account, so it is reported rather than clamped.
      available: tracked ? roundDays(entitled - used - pending) : null,
      allocation: allocation ?? null,
    };
  });
}

/**
 * The admin view: every active leave type's balance, each with the per-person override
 * behind it. The employee's app is never sent a balance — the client's rule is that only
 * HR sees it.
 */
export async function balancesWithAllocationsFor(
  userId: number,
  year: number,
  types?: LeaveType[],
): Promise<LeaveBalanceWithAllocation[]> {
  return computeBalances(userId, year, types ?? (await listLeaveTypes({ activeOnly: true, kind: 'leave' })));
}

/** How many of the employee's own requests are waiting for a decision. For the dashboard. */
export async function pendingLeaveCount(userId: number): Promise<number> {
  return countPendingRequests({ userId });
}

/** The next approved leave, wfh or field day that has not ended, or null. For the dashboard. */
export async function nextApprovedLeave(
  userId: number,
): Promise<{ id: number; startDate: string; endDate: string; typeName: string; kind: LeaveType['kind'] } | null> {
  const row = await nextApprovedRow(userId);
  if (!row) return null;
  return {
    id: row.id,
    startDate: row.start_date,
    endDate: row.end_date,
    typeName: row.type_name,
    kind: row.type_kind,
  };
}

export async function findLeaveRequest(id: number): Promise<LeaveRequest | null> {
  const row = await findRequestRow(id);
  return row ? toLeaveRequest(row) : null;
}

/* -------------------------------------------------------------------------- */
/* The rules                                                                   */
/* -------------------------------------------------------------------------- */

type Problem = {
  field: 'leaveTypeId' | 'startDate' | 'endDate' | 'halfDay' | 'compOffEarnedOn' | 'form';
  message: string;
};

/**
 * Who reads a refusal. The employee applying in the app is "you" and is sent to HR for
 * anything the app cannot do; HR applying on their behalf on the website (migration 044)
 * reads about "their" requests, and is not told to contact itself.
 */
export type Voice = { their: 'your' | 'their'; theyHave: 'you have' | 'they have'; contactHr: boolean };
export const EMPLOYEE_VOICE: Voice = { their: 'your', theyHave: 'you have', contactHr: true };
export const HR_VOICE: Voice = { their: 'their', theyHave: 'they have', contactHr: false };

type DraftRequest = {
  leaveTypeId: number;
  startDate: string;
  endDate: string;
  halfDay: HalfDay;
  /** Compensatory leave only; ignored for every other type. */
  compOffEarnedOn?: string | null;
};

type StaticAssessment = {
  type: LeaveType | null;
  count: LeaveDayCount;
  problems: Problem[];
};

/** Says, in plain words, why a range costs nothing. */
function nothingToApplyFor(start: string, end: string, count: LeaveDayCount, voice: Voice = EMPLOYEE_VOICE): string {
  const phrases: string[] = [];
  const reasons = new Set(count.excluded.map((entry) => entry.reason));
  if (reasons.has('weekly_off')) phrases.push('a weekly off');
  if (reasons.has('holiday')) phrases.push('a holiday');
  if (reasons.has('not_employed')) phrases.push(`outside ${voice.their} employment dates`);
  const list =
    phrases.length <= 1 ? (phrases[0] ?? 'not a working day') : `${phrases.slice(0, -1).join(', ')} or ${phrases.at(-1)}`;

  if (start === end) {
    const holiday = count.excluded.find((entry) => entry.reason === 'holiday')?.name;
    return `${humanDate(start)} is ${list}${holiday ? ` (${holiday})` : ''}, so there is nothing to apply for.`;
  }
  return `Every date from ${humanRange(start, end)} is ${list}, so there is nothing to apply for.`;
}

/**
 * Why a day worked does not earn compensatory leave, or null when it does. Worded for
 * either reader — the employee applying, or the administrator approving.
 */
function whyNotEarned(day: WorkedOffDay): string | null {
  const date = humanDate(day.date);
  if (day.reason === null) return `${date} was a working day, so it does not earn compensatory leave.`;
  if (day.date >= companyToday()) return `${date} is not over yet, so its hours are not final.`;
  if (day.workedMinutes === null) {
    return `There is no finished attendance on ${date} (no check-in, or no check-out). An attendance correction comes first.`;
  }
  if (day.requiredMinutes === null) {
    return `${date} was worked without a shift, so there is no full day to measure it against. Please contact HR.`;
  }
  if (!day.over) return `The shift worked on ${date} has not ended yet, so its hours are not final.`;
  if (!earns(day)) {
    return `${hoursText(day.workedMinutes)} was worked on ${date}. Compensatory leave needs a full day on the shift: ${hoursText(
      day.requiredMinutes,
    )}.`;
  }
  return null;
}

/**
 * The compensatory leave rules that need no lock: the day worked is named and earned it,
 * and the day off is one whole day after it and within the validity. Whether the day
 * worked is still unclaimed is `assessState`'s question, asked under the lock. (Half days
 * are refused by the type's `allowHalfDay`, which the migration sets off for good.)
 */
async function compOffProblems(userId: number, draft: DraftRequest, today: string): Promise<Problem[]> {
  const earnedOn = draft.compOffEarnedOn ?? null;
  if (!earnedOn) return [{ field: 'compOffEarnedOn', message: 'Choose the weekly off or holiday you worked.' }];

  const problems: Problem[] = [];
  if (draft.startDate !== draft.endDate) {
    problems.push({
      field: 'endDate',
      message: 'Compensatory leave is one day for each day worked. Apply for each day separately.',
    });
  }

  const { compOffValidityDays } = await getHrSettings();
  const useBy = compOffUseBy(earnedOn, compOffValidityDays);
  if (useBy < today) {
    problems.push({
      field: 'compOffEarnedOn',
      message: `Compensatory leave for ${humanDate(earnedOn)} had to be taken by ${humanDate(useBy)}.`,
    });
    return problems;
  }

  const why = whyNotEarned(await workedOffDay(userId, earnedOn));
  if (why) {
    problems.push({ field: 'compOffEarnedOn', message: why });
  } else if (draft.startDate <= earnedOn) {
    problems.push({
      field: 'startDate',
      message: `Compensatory leave is taken after the day worked. Choose a date after ${humanDate(earnedOn)}.`,
    });
  } else if (draft.startDate > useBy) {
    problems.push({
      field: 'startDate',
      message: `Compensatory leave for ${humanDate(earnedOn)} must be taken by ${humanDate(useBy)}.`,
    });
  }
  return problems;
}

/**
 * The checks that need no lock: the type, the dates, the half-day rule, and the day
 * count. Every problem is collected rather than stopping at the first, so the preview
 * can show them all at once.
 */
async function assessStatic(userId: number, draft: DraftRequest, voice: Voice): Promise<StaticAssessment> {
  const problems: Problem[] = [];
  const { startDate: start, endDate: end, halfDay } = draft;
  const today = companyToday();

  const type = await findLeaveType(draft.leaveTypeId);
  if (!type || !type.isActive) {
    problems.push({ field: 'leaveTypeId', message: 'Choose a leave type from the list.' });
  }

  const span = daysBetween(start, end) + 1;
  if (end < start) {
    problems.push({ field: 'endDate', message: 'The end date cannot be before the start date.' });
  } else {
    if (span > LEAVE_RULES.maxSpanDays) {
      problems.push({
        field: 'endDate',
        message: `One request can cover at most ${LEAVE_RULES.maxSpanDays} days. Split longer leave into separate requests.`,
      });
    }
    /*
     * One year per request, because a balance is a calendar year's: a request from
     * 28 December to 3 January would otherwise be charged entirely to the old year.
     */
    if (start.slice(0, 4) !== end.slice(0, 4)) {
      problems.push({ field: 'endDate', message: 'Apply for each year separately.' });
    }
  }

  if (daysBetween(start, today) > LEAVE_RULES.maxBackdateDays) {
    problems.push({
      field: 'startDate',
      message: voice.contactHr
        ? `Leave can be applied for at most ${LEAVE_RULES.maxBackdateDays} days back. Please contact HR for anything older.`
        : `Leave can be recorded at most ${LEAVE_RULES.maxBackdateDays} days back.`,
    });
  }
  if (daysBetween(today, start) > LEAVE_RULES.maxAheadDays) {
    problems.push({ field: 'startDate', message: 'Leave can be applied for at most a year ahead.' });
  }

  if (halfDay !== 'none') {
    if (start !== end) {
      problems.push({ field: 'halfDay', message: 'A half day must start and end on the same date.' });
    } else if (type && !type.allowHalfDay) {
      problems.push({ field: 'halfDay', message: `${type.name} cannot be taken as a half day.` });
    }
  }

  if (type?.isCompOff) problems.push(...(await compOffProblems(userId, draft, today)));

  // Only counted for a range the calendar can walk; the problems above already explain
  // anything else.
  let count: LeaveDayCount = { days: 0, excluded: [] };
  if (end >= start && span <= LEAVE_RULES.maxSpanDays) {
    count = await countLeaveDays(userId, start, end, halfDay);
    if (count.days === 0) {
      problems.push({ field: 'startDate', message: nothingToApplyFor(start, end, count, voice) });
    }
  }

  return { type, count, problems };
}

type StateAssessment = {
  problems: Problem[];
  tracked: boolean;
  /** Before this request. Null when untracked. */
  available: number | null;
};

/**
 * The checks that depend on what else exists — other requests and the balance. Inside an
 * application these run on the locked connection; the preview runs them on the pool.
 */
async function assessState(
  db: Db,
  userId: number,
  type: LeaveType,
  draft: DraftRequest,
  days: number,
  voice: Voice,
): Promise<StateAssessment> {
  const problems: Problem[] = [];

  const overlap = await findOverlap(db, userId, draft.startDate, draft.endDate, draft.halfDay);
  if (overlap) {
    problems.push({
      field: 'startDate',
      message: `This overlaps ${voice.their} ${overlap.status} ${overlap.type_name} request for ${humanRange(
        overlap.start_date,
        overlap.end_date,
      )}${halfLabel(overlap.half_day)}.`,
    });
  }

  // Compensatory leave's balance is the days worked and not yet used; what matters is
  // that THIS day worked is one of them. Read under the lock, so two requests sent at once
  // cannot both name it (the unique key on `comp_off_claim` is the last word if they do).
  if (type.isCompOff) {
    const earnedOn = draft.compOffEarnedOn ?? null;
    const free = await freeCompOffDays(userId, db);
    if (earnedOn) {
      const claimed = await claimedCompOffDays(db, userId, earnedOn, earnedOn);
      if (claimed.has(earnedOn)) {
        problems.push({
          field: 'compOffEarnedOn',
          message: `${humanDate(earnedOn)} has already been used for compensatory leave.`,
        });
      }
    }
    return { problems, tracked: true, available: free.length };
  }

  // Earned Leave is never refused for want of balance: HR approves it, and the days the
  // balance does not cover are loss of pay. Nor is the balance the employee's to see.
  if (type.monthlyAccrual) return { problems, tracked: true, available: null };

  const year = Number(draft.startDate.slice(0, 4));
  const [balance] = await computeBalances(userId, year, [type], db);
  const tracked = balance?.tracked ?? false;
  const available = balance?.available ?? null;

  // Pending requests count against what is left, so two applications cannot together
  // promise days that only one of them can have. The refusal names no number: balances
  // are for HR to see.
  if (tracked && available !== null && days > 0 && roundDays(available - days) < 0) {
    problems.push({
      field: 'form',
      message: voice.contactHr
        ? `This is more ${type.name} than you have left. Please contact HR.`
        : `This is more ${type.name} than they have left: ${dayCount(Math.max(0, available))} available.`,
    });
  }

  return { problems, tracked, available };
}

function refusal(problems: Problem[]): HttpError {
  const fieldErrors: Record<string, string> = {};
  for (const problem of problems) {
    if (problem.field !== 'form' && !fieldErrors[problem.field]) fieldErrors[problem.field] = problem.message;
  }
  return new HttpError(400, problems[0]?.message ?? 'That request cannot be made.', {
    code: 'bad_request',
    fieldErrors,
    details: { problems: problems.map((problem) => problem.message) },
  });
}

/* -------------------------------------------------------------------------- */
/* Preview                                                                     */
/* -------------------------------------------------------------------------- */

export type LeavePreview = {
  days: number;
  excluded: LeaveDayCount['excluded'];
  tracked: boolean;
  /**
   * Always null: the employee is not shown a balance (the client's rule — only HR sees it).
   * Kept in the response so app builds that read it still render.
   */
  balanceAfter: null;
  /** Every reason the application would be refused. Empty means it would be accepted. */
  problems: string[];
};

/**
 * The same checks as an application, reported rather than thrown, so the app can say
 * "3 working days" — or exactly what is wrong — before submitting.
 */
export async function previewLeave(
  userId: number,
  draft: DraftRequest,
  voice: Voice = EMPLOYEE_VOICE,
): Promise<LeavePreview> {
  const assessment = await assessStatic(userId, draft, voice);
  const problems = [...assessment.problems];

  let tracked = false;

  if (assessment.type) {
    const state = await assessState(null, userId, assessment.type, draft, assessment.count.days, voice);
    problems.push(...state.problems);
    tracked = state.tracked;
  }

  return {
    days: assessment.count.days,
    excluded: assessment.count.excluded,
    tracked,
    balanceAfter: null,
    problems: problems.map((problem) => problem.message),
  };
}

/* -------------------------------------------------------------------------- */
/* Applying                                                                    */
/* -------------------------------------------------------------------------- */

function isDuplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ER_DUP_ENTRY';
}

/** The duplicate was on the compensatory leave claim, not on the client key. */
function isDuplicateClaim(error: unknown): boolean {
  return isDuplicateKey(error) && String((error as { message?: string }).message).includes('uq_hr_leave_requests_comp_off');
}

export type ApplyResult = { request: LeaveRequest; deduplicated: boolean };

export type ApplyOptions = {
  /** HR raising it for the employee on the website (migration 044). Absent: the employee. */
  creator?: Creator | null;
  /**
   * The creator is approving it at once (they hold the approve permission). Only changes
   * who is told what: the approval's own notice is the employee's news, and the manager
   * is told it is decided rather than that HR will decide.
   */
  approveNow?: boolean;
};

/**
 * Raises a request.
 *
 * ORDER MATTERS:
 *
 *   1. The client key first. A retry of a request that already succeeded must get that
 *      request back — not "this overlaps your pending request", which is what every
 *      other check would now say about it.
 *   2. The static checks, with no lock held.
 *   3. In ONE transaction that first locks the employee's row: the client key again (a
 *      concurrent retry may have committed while this waited), the overlap and balance
 *      checks, and the insert. Two applications at once therefore cannot both pass on
 *      the same remaining days.
 */
export async function applyForLeave(
  userId: number,
  input: DraftRequest & { reason: string; clientKey: string },
  options: ApplyOptions = {},
): Promise<ApplyResult> {
  const creator = options.creator ?? null;
  const voice = creator ? HR_VOICE : EMPLOYEE_VOICE;

  const replay = await findRequestByClientKey(userId, input.clientKey);
  if (replay) return { request: toLeaveRequest(replay), deduplicated: true };

  const assessment = await assessStatic(userId, input, voice);
  if (assessment.problems.length > 0 || !assessment.type) throw refusal(assessment.problems);
  const type = assessment.type;
  const days = assessment.count.days;
  const compOffEarnedOn = type.isCompOff ? (input.compOffEarnedOn ?? null) : null;

  let outcome: { id: number; deduplicated: boolean };
  try {
    outcome = await withTransaction(async (connection) => {
      const exists = await lockEmployee(connection, userId);
      if (!exists) {
        throw notFound(creator ? 'Employee not found.' : 'Your account could not be found. Please sign in again.');
      }

      const raced = await findRequestByClientKey(userId, input.clientKey, connection);
      if (raced) return { id: raced.id, deduplicated: true };

      const state = await assessState(connection, userId, type, input, days, voice);
      if (state.problems.length > 0) throw refusal(state.problems);

      const id = await insertRequest(connection, {
        userId,
        leaveTypeId: type.id,
        startDate: input.startDate,
        endDate: input.endDate,
        halfDay: input.halfDay,
        days,
        reason: input.reason,
        clientKey: input.clientKey,
        compOffEarnedOn,
        creator,
      });
      return { id, deduplicated: false };
    });
  } catch (error) {
    if (isDuplicateClaim(error) && compOffEarnedOn) {
      throw refusal([
        { field: 'compOffEarnedOn', message: `${humanDate(compOffEarnedOn)} has already been used for compensatory leave.` },
      ]);
    }
    // The unique (user, client_key) key is the last word on a replay that raced past
    // both reads above.
    if (isDuplicateKey(error)) {
      const winner = await findRequestByClientKey(userId, input.clientKey);
      if (winner) return { request: toLeaveRequest(winner), deduplicated: true };
    }
    throw error;
  }

  const row = (await findRequestRow(outcome.id))!;
  if (!outcome.deduplicated) {
    // Who decides it is its workflow's (phase 6). Loaded lazily: the engine calls back into
    // this file to decide, and a static import both ways would be a cycle.
    const { startWorkflowQuietly } = await import('../workflow/workflow.engine');
    await startWorkflowQuietly('leave_request', row.id);
    logger.info('HR leave requested', {
      userId,
      id: outcome.id,
      type: type.code,
      days,
      onBehalfOf: creator ? { accountId: creator.accountId } : undefined,
    });
    const range = `${humanRange(row.start_date, row.end_date)}${halfLabel(row.half_day)}${earnedLabel(
      row.comp_off_earned_on,
    )}`;
    /*
     * The manager is told either way. Work from home and field work wait for THEIR decision;
     * leave is HR's to decide on the admin portal (whose queue and badge show it), and the
     * manager hears of it only to plan around it.
     */
    if (row.manager_id) {
      const next = options.approveNow
        ? 'Approved by HR.'
        : type.kind === 'leave'
          ? 'HR will decide on it.'
          : 'Waiting for your decision.';
      await notifyHr({
        userIds: [row.manager_id],
        kind: 'leave_submitted',
        title: creator
          ? `${type.name} for ${row.employee_name}, added by ${creator.name}`
          : `${type.name} request from ${row.employee_name}`,
        body: `${range} · ${dayCount(days)}. ${next}`,
        entityType: 'leave_request',
        entityId: row.id,
      });
    }
    // Raised for them: the employee should not find it in their list unannounced. When it is
    // approved at once, the approval's notice says so instead.
    if (creator && !options.approveNow) await announceAddedLeave(toLeaveRequest(row), creator);
  }
  return { request: toLeaveRequest(row), deduplicated: outcome.deduplicated };
}

/**
 * Tells the employee HR applied for something for them. Also sent by the route when an
 * "approve now" is refused, since the approval's notice will then not come.
 */
export async function announceAddedLeave(request: LeaveRequest, creator: Creator): Promise<void> {
  const range = `${humanRange(request.startDate, request.endDate)}${halfLabel(request.halfDay)}${earnedLabel(
    request.compOffEarnedOn,
  )}`;
  await notifyHr({
    userIds: [request.userId],
    kind: 'added_for_you',
    title: `${creator.name} added ${request.leaveType.name} for you`,
    body: `${range} · ${dayCount(request.days)}. ${
      request.leaveType.kind === 'leave' ? 'HR will decide on it.' : 'Waiting for a decision.'
    }`,
    entityType: 'leave_request',
    entityId: request.id,
  });
}

/* -------------------------------------------------------------------------- */
/* Withdrawing                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The employee withdraws their own request: any pending one, or an approved one that
 * has not started. Leave already begun is HR's to adjust — it may already be on a
 * payslip — so the app sends them there rather than rewriting history.
 */
export async function cancelLeave(userId: number, id: number): Promise<LeaveRequest> {
  const current = await findRequestRow(id);
  if (!current || current.user_id !== userId) throw notFound('Leave request not found.');

  // Under the employee's lock, like an approval: the Earned Leave it was paid from goes
  // back in the same transaction that cancels it.
  const was = await withTransaction(async (connection) => {
    await lockEmployee(connection, userId);
    const outcome = await markCancelled(connection, id, userId);
    if (outcome === 'approved') await reverseDebit(connection, current, 'Cancelled by the employee', null);
    return outcome;
  });
  const after = (await findRequestRow(id))!;

  if (!was) {
    if (after.status === 'cancelled') throw badRequest('That request is already cancelled.');
    if (after.status === 'approved') {
      throw badRequest('This leave has already started, so it can no longer be cancelled here. Please contact HR.');
    }
    throw badRequest('That request has already been decided.');
  }

  logger.info('HR leave cancelled', { userId, id, was });
  const { cancelWorkflowQuietly } = await import('../workflow/workflow.engine');
  await cancelWorkflowQuietly('leave_request', id, after.employee_name);

  // The manager who approved it is planning around it; a pending one simply leaves
  // their queue.
  if (was === 'approved' && after.manager_id) {
    await notifyHr({
      userIds: [after.manager_id],
      kind: 'leave_cancelled',
      title: `${after.employee_name} cancelled approved ${after.type_name}`,
      body: `${humanRange(after.start_date, after.end_date)}${halfLabel(after.half_day)} is no longer booked off.`,
      entityType: 'leave_request',
      entityId: id,
    });
  }

  return toLeaveRequest(after);
}

/* -------------------------------------------------------------------------- */
/* Deciding                                                                    */
/* -------------------------------------------------------------------------- */

/** What an administrator may change when approving. Absent fields leave the request as asked. */
export type ApprovalChanges = {
  startDate?: string | null;
  endDate?: string | null;
  /** Earned Leave only: how many of the days are paid from the balance. */
  paidDays?: number | null;
};

/** How a request would be approved — the dates, the day count and, for Earned Leave, the pay. */
type ApprovalPlan = {
  type: LeaveType | null;
  startDate: string;
  endDate: string;
  halfDay: HalfDay;
  days: number;
  excluded: LeaveDayCount['excluded'];
  /** Set when the dates differ from those asked for. */
  datesChanged: boolean;
  /** Earned Leave only. */
  balance: number | null;
  maxPaidDays: number | null;
  pay: { paidDays: number; unpaidDays: number; unpaidFrom: string | null } | null;
  problems: string[];
};

/**
 * The most of `days` the balance can pay. Whole days, because the paid days of a request
 * are its FIRST working days and a day is either paid or not; a half-day request is paid
 * if there is half a day to pay it with.
 */
function payableDays(days: number, balance: number): number {
  if (days < 1) return balance >= days ? days : 0;
  return Math.min(days, Math.max(0, Math.floor(balance)));
}

/**
 * Works out an approval without making it: the checks the decision runs, collected rather
 * than thrown, so the approve dialog can show the split — and every reason it would be
 * refused — before the administrator confirms. `db` is the locked connection when deciding.
 */
async function planApproval(db: Db, row: LeaveRequestRow, changes: ApprovalChanges): Promise<ApprovalPlan> {
  const problems: string[] = [];
  const type = await findLeaveType(row.leave_type_id, db);

  const startDate = changes.startDate ?? row.start_date;
  const endDate = changes.endDate ?? row.end_date;
  const datesChanged = startDate !== row.start_date || endDate !== row.end_date;
  // Moved dates are whole days; a half day survives only if its one date is kept.
  const halfDay: HalfDay = datesChanged ? 'none' : row.half_day;

  let days = roundDays(Number(row.days));
  let excluded: LeaveDayCount['excluded'] = [];

  if (datesChanged) {
    if (type?.isCompOff) {
      problems.push('Compensatory leave is approved for the day asked for. Reject it instead if that day cannot be given.');
    } else if (endDate < startDate) {
      problems.push('The last day cannot be before the first day.');
    } else if (daysBetween(startDate, endDate) + 1 > LEAVE_RULES.maxSpanDays) {
      problems.push(`One request can cover at most ${LEAVE_RULES.maxSpanDays} days.`);
    } else if (startDate.slice(0, 4) !== endDate.slice(0, 4)) {
      problems.push('The dates must fall in one calendar year.');
    } else {
      const count = await countLeaveDays(row.user_id, startDate, endDate, halfDay);
      days = count.days;
      excluded = count.excluded;
      if (days === 0) {
        problems.push(nothingToApplyFor(startDate, endDate, count, HR_VOICE).replace('apply for', 'approve'));
      }

      const overlap = await findOverlap(db, row.user_id, startDate, endDate, halfDay, row.id);
      if (overlap) {
        problems.push(
          `Those dates overlap ${row.employee_name}'s ${overlap.status} ${overlap.type_name} request for ${humanRange(
            overlap.start_date,
            overlap.end_date,
          )}${halfLabel(overlap.half_day)}.`,
        );
      }
    }
  }

  if (changes.paidDays !== undefined && changes.paidDays !== null && !type?.monthlyAccrual) {
    problems.push(`Only Earned Leave is split into paid and unpaid days; ${row.type_name} is approved as it is.`);
  }

  let balance: number | null = null;
  let maxPaidDays: number | null = null;
  let pay: ApprovalPlan['pay'] = null;

  if (type?.isCompOff) {
    /*
     * The day worked must still have earned it: its attendance may have been corrected
     * since. Its lapse is not re-checked — the request was raised in time, and the day off
     * was checked to fall within the validity then.
     */
    const why = row.comp_off_earned_on
      ? whyNotEarned(await workedOffDay(row.user_id, row.comp_off_earned_on))
      : 'The request does not say which weekly off or holiday was worked.';
    if (why) problems.push(`This cannot be approved. ${why}`);
  } else if (type?.monthlyAccrual) {
    // The paid days come out of the balance; whatever it does not cover is loss of pay.
    balance = (await ledgerTotals(db, row.user_id, type.id)).balance;
    maxPaidDays = payableDays(days, balance);
    const paidDays = changes.paidDays ?? maxPaidDays;
    if (paidDays > days) {
      problems.push(`The request is ${dayCount(days)}, so at most ${dayCount(days)} can be paid.`);
    } else if (paidDays > maxPaidDays) {
      problems.push(
        `${row.employee_name} has ${dayCount(Math.max(0, balance))} of ${type.name}, so at most ${dayCount(
          maxPaidDays,
        )} can be paid.`,
      );
    } else if (days > 0) {
      const unpaidDays = roundDays(days - paidDays);
      let unpaidFrom: string | null = null;
      if (unpaidDays > 0) {
        const { workingDates } = await leaveWorkingDates(row.user_id, startDate, endDate);
        unpaidFrom = workingDates[Math.floor(paidDays)] ?? null;
      }
      pay = { paidDays, unpaidDays, unpaidFrom };
    }
  } else if (type) {
    /*
     * A quota type: an approval must never take approved days past the entitlement. Other
     * PENDING requests are not counted — they have not been granted, and each faces this
     * same check when it is.
     */
    const year = Number(startDate.slice(0, 4));
    const [standing] = await computeBalances(row.user_id, year, [type], db);
    if (standing?.tracked && standing.entitled !== null) {
      const left = roundDays(standing.entitled - standing.used);
      if (roundDays(left - days) < 0) {
        problems.push(
          `Approving this would take ${row.employee_name} past their ${type.name} entitlement: ${dayCount(
            Math.max(0, left),
          )} left of ${dayCount(standing.entitled)}, and this request is ${dayCount(days)}.`,
        );
      }
    }
  }

  return { type, startDate, endDate, halfDay, days, excluded, datesChanged, balance, maxPaidDays, pay, problems };
}

/**
 * What approving would do, for the admin portal's approve dialog: the days, the Earned
 * Leave balance and the paid / unpaid split — and every reason it would be refused.
 */
export async function previewApproval(id: number, changes: ApprovalChanges): Promise<ApprovalPreview> {
  const row = await findRequestRow(id);
  if (!row) throw notFound('Leave request not found.');
  const plan = await planApproval(null, row, changes);
  const problems = [...plan.problems];
  if (row.status !== 'pending') problems.unshift('That request has already been decided.');
  return {
    startDate: plan.startDate,
    endDate: plan.endDate,
    halfDay: plan.halfDay,
    days: plan.days,
    excluded: plan.excluded,
    balance: plan.balance,
    paidDays: plan.pay?.paidDays ?? (plan.type?.monthlyAccrual ? 0 : null),
    unpaidDays: plan.pay?.unpaidDays ?? (plan.type?.monthlyAccrual ? plan.days : null),
    maxPaidDays: plan.maxPaidDays,
    problems,
  };
}

/**
 * Gives back the Earned Leave an approved request was paid from, when it is cancelled.
 * The unique (request, kind) key makes it once only, whoever cancels and however often.
 */
export async function reverseDebit(
  db: Db,
  row: Pick<LeaveRequestRow, 'id' | 'user_id' | 'leave_type_id' | 'start_date' | 'end_date' | 'half_day'>,
  note: string,
  by: string | null,
): Promise<void> {
  const days = await debitFor(db, row.id);
  if (days <= 0) return;
  await insertLedgerEntry(db, {
    userId: row.user_id,
    leaveTypeId: row.leave_type_id,
    entryDate: companyToday(),
    kind: 'reversal',
    days,
    leaveRequestId: row.id,
    note: `${note}: ${humanRange(row.start_date, row.end_date)}${halfLabel(row.half_day)}`,
    createdByName: by,
  });
}

/**
 * Approves or rejects a pending request. Shared by the admin portal and team managers;
 * WHO may decide is the caller's check, this enforces only the rules of the decision.
 *
 * Approval runs `planApproval` again inside a transaction holding the employee's row lock —
 * the entitlement or the Earned Leave balance may have changed since the dialog was opened
 * — and writes the approval, the new dates and the debit of the paid days together.
 *
 * Both outcomes are guarded `WHERE status = 'pending'`, so two deciders cannot both win;
 * the loser is told the request has already been decided.
 */
export async function decideLeave(
  id: number,
  decision: 'approve' | 'reject',
  reviewer: Reviewer,
  note: string | null,
  changes: ApprovalChanges = {},
): Promise<LeaveRequest> {
  const current = await findRequestRow(id);
  if (!current) throw notFound('Leave request not found.');

  if (decision === 'approve') {
    await withTransaction(async (connection) => {
      await lockEmployee(connection, current.user_id);

      const row = await findRequestRow(id, connection);
      if (!row || row.status !== 'pending') throw badRequest('That request has already been decided.');

      const plan = await planApproval(connection, row, changes);
      if (plan.problems.length > 0) {
        throw new HttpError(400, plan.problems[0]!, { code: 'bad_request', details: { problems: plan.problems } });
      }

      const moved = await markApproved(connection, id, reviewer, note, {
        dates: plan.datesChanged
          ? { startDate: plan.startDate, endDate: plan.endDate, halfDay: plan.halfDay, days: plan.days }
          : null,
        pay: plan.pay,
      });
      if (!moved) throw badRequest('That request has already been decided.');

      if (plan.type?.monthlyAccrual && plan.pay && plan.pay.paidDays > 0) {
        await insertLedgerEntry(connection, {
          userId: row.user_id,
          leaveTypeId: plan.type.id,
          entryDate: companyToday(),
          kind: 'debit',
          days: -plan.pay.paidDays,
          leaveRequestId: id,
          note: `Leave ${humanRange(plan.startDate, plan.endDate)}${halfLabel(plan.halfDay)}`,
          createdByName: reviewer.name,
        });
      }
    });
  } else {
    const moved = await markDecision(null, id, 'rejected', reviewer, note);
    if (!moved) throw badRequest('That request has already been decided.');
  }

  const after = (await findRequestRow(id))!;
  const decided = toLeaveRequest(after);
  const asked = decided.requested ?? decided;
  const range = (start: string, end: string, half: HalfDay) =>
    `${humanRange(start, end)}${halfLabel(half)}${earnedLabel(after.comp_off_earned_on)}`;

  // Raised for them by HR: it was never "your request".
  const subject =
    decided.createdVia === 'on_behalf'
      ? `The ${after.type_name} ${decided.createdByName ?? 'HR'} added for you`
      : 'Your request';

  // Told what was approved when it differs from what was asked, and which days are unpaid.
  const approvedBody = (): string => {
    let body = `${subject} for ${range(asked.startDate, asked.endDate, asked.halfDay)} was approved`;
    if (decided.requested) body += ` for ${range(decided.startDate, decided.endDate, decided.halfDay)}`;
    body += note ? `: ${note}` : '.';
    if (decided.unpaidDays && decided.unpaidDays > 0) {
      body += ` ${dayCount(decided.unpaidDays)} of it ${decided.unpaidDays === 1 ? 'is' : 'are'} unpaid (loss of pay)${
        decided.unpaidFrom ? `, from ${humanDate(decided.unpaidFrom)}` : ''
      }.`;
    }
    return body;
  };

  await notifyHr({
    userIds: [after.user_id],
    kind: decision === 'approve' ? 'leave_approved' : 'leave_rejected',
    title: decision === 'approve' ? `${after.type_name} approved` : `${after.type_name} not approved`,
    body:
      decision === 'approve'
        ? approvedBody()
        : `${subject} for ${range(after.start_date, after.end_date, after.half_day)} was not approved${
            note ? `: ${note}` : '.'
          }`,
    entityType: 'leave_request',
    entityId: id,
  });

  logger.info(`HR leave ${decision === 'approve' ? 'approved' : 'rejected'}`, {
    id,
    userId: after.user_id,
    reviewerType: reviewer.type,
    paidDays: decided.paidDays,
    unpaidDays: decided.unpaidDays,
    datesChanged: decided.requested !== null,
  });

  return decided;
}

/** The raw row, for callers (team routes) that need the owner before deciding. */
export async function findLeaveRequestRow(id: number): Promise<LeaveRequestRow | null> {
  return findRequestRow(id);
}
