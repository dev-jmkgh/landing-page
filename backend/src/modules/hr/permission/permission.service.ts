import type { PoolConnection } from 'mysql2/promise';
import {
  execute,
  query,
  queryOne,
  withTransaction,
  type ResultSetHeader,
  type RowDataPacket,
  type SqlParam,
} from '../../../db/pool';
import { HttpError, badRequest, notFound } from '../../../utils/httpError';
import { logger } from '../../../utils/logger';
import { LOCAL_TODAY } from '../attendance/attendance.schema';
import { rejudgeDay } from '../attendance/dayJudge';
import type { Reviewer } from '../attendance/regularisation.service';
import { companyToday, countLeaveDays, daysBetween } from '../calendar/calendar.service';
import type { Page } from '../hr.schema';
import { lockEmployee } from '../leave/leave.repository';
import { EMPLOYEE_VOICE, HR_VOICE, humanDate, humanRange, type Voice } from '../leave/leave.service';
import { notifyHr } from '../notifications/hrNotifications.repository';
import { createdFields, creatorValues, type CreatedVia, type Creator } from '../onBehalf';
import { getHrSettings } from '../settings/hrSettings';
import {
  PERMISSION_RULES,
  type PermissionPolicy,
  type PermissionPreview,
  type PermissionRequest,
  type PermissionStatus,
  type PermissionUsage,
} from './permission.schema';

/**
 * Permission — a few hours off within a working day (migration 044). See permission.schema
 * for what it is; this file holds the rules, asking, withdrawing and deciding.
 *
 * It follows leave's shape on purpose, because it is decided the same way:
 *
 *   - Asking checks what needs no lock first, then — in ONE transaction that first locks the
 *     employee's row — the overlaps and the monthly allowance, and inserts. Two requests sent
 *     at once therefore cannot both pass on the same remaining minutes.
 *   - A retry of the same submission (`clientKey`) returns the first one.
 *   - HR decides on the website. An approval is checked again under the lock against what is
 *     APPROVED (pending requests have not been granted), and moves the row only
 *     `WHERE status = 'pending'`, so of two deciders exactly one wins.
 *   - Approving, or withdrawing an approved permission, re-judges that day (`rejudgeDay`):
 *     the approved minutes count as worked.
 *
 * The employee is never told how much of the allowance is left — balances are HR's to see,
 * as with leave. They are told the policy, and why a request cannot be made.
 */

type Db = PoolConnection | null;

/* -------------------------------------------------------------------------- */
/* Rows                                                                        */
/* -------------------------------------------------------------------------- */

interface Row extends RowDataPacket {
  id: number;
  user_id: number;
  manager_id: number | null;
  employee_name: string;
  employee_code: string;
  work_date: string;
  start_time: string;
  end_time: string;
  minutes: number;
  reason: string;
  status: PermissionStatus;
  reviewer_type: 'admin' | 'manager' | null;
  reviewer_name: string | null;
  reviewed_at: Date | string | null;
  review_note: string | null;
  cancelled_at: Date | string | null;
  created_via: CreatedVia;
  created_by_name: string | null;
  created_at: Date | string;
  can_cancel: number;
}

const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);

/*
 * `can_cancel` is decided in SQL against the COMPANY's today — the same expression the
 * cancel UPDATE is guarded by — so the button and the refusal cannot disagree.
 */
const SELECT = `
  SELECT p.id, p.user_id, u.manager_id, u.name AS employee_name, u.employee_code,
         DATE_FORMAT(p.work_date, '%Y-%m-%d') AS work_date,
         TIME_FORMAT(p.start_time, '%H:%i') AS start_time,
         TIME_FORMAT(p.end_time, '%H:%i')   AS end_time,
         p.minutes, p.reason, p.status,
         p.reviewer_type, p.reviewer_name, p.reviewed_at, p.review_note, p.cancelled_at,
         p.created_via, p.created_by_name, p.created_at,
         (p.status = 'pending' OR (p.status = 'approved' AND p.work_date > ${LOCAL_TODAY})) AS can_cancel
    FROM hr_permission_requests p
    JOIN hr_users u ON u.id = p.user_id
`;

function toRecord(row: Row): PermissionRequest {
  return {
    id: row.id,
    userId: row.user_id,
    employeeName: row.employee_name,
    employeeCode: row.employee_code,
    workDate: row.work_date,
    startTime: row.start_time,
    endTime: row.end_time,
    minutes: Number(row.minutes),
    reason: row.reason,
    status: row.status,
    reviewerType: row.reviewer_type,
    reviewerName: row.reviewer_name,
    reviewedAt: iso(row.reviewed_at),
    reviewNote: row.review_note,
    cancelledAt: iso(row.cancelled_at),
    ...createdFields(row),
    createdAt: new Date(row.created_at).toISOString(),
    canCancel: Number(row.can_cancel) === 1,
  };
}

async function selectRows(db: Db, sql: string, params: SqlParam[]): Promise<Row[]> {
  if (db) {
    const [rows] = await db.execute<Row[]>(sql, params);
    return rows;
  }
  return query<Row>(sql, params);
}

async function findRow(id: number, db: Db = null): Promise<Row | null> {
  return (await selectRows(db, `${SELECT} WHERE p.id = ?`, [id]))[0] ?? null;
}

async function findByClientKey(userId: number, clientKey: string, db: Db = null): Promise<Row | null> {
  return (await selectRows(db, `${SELECT} WHERE p.user_id = ? AND p.client_key = ? LIMIT 1`, [userId, clientKey]))[0] ?? null;
}

export async function findPermission(id: number): Promise<PermissionRequest | null> {
  const row = await findRow(id);
  return row ? toRecord(row) : null;
}

/* -------------------------------------------------------------------------- */
/* Words                                                                       */
/* -------------------------------------------------------------------------- */

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** `90` → `1h 30m`, `120` → `2h`, `45` → `45m`. */
export function durationText(minutes: number): string {
  const sign = minutes < 0 ? '-' : '';
  const value = Math.abs(minutes);
  const hours = Math.floor(value / 60);
  const rest = value % 60;
  if (hours === 0) return `${sign}${rest}m`;
  return `${sign}${rest === 0 ? `${hours}h` : `${hours}h ${rest}m`}`;
}

/** `2026-12` → `December 2026`. */
function monthName(month: string): string {
  const [year, number] = month.split('-');
  return `${MONTH_NAMES[Number(number) - 1] ?? number} ${year}`;
}

/** `10:00–12:00 on 3 Dec 2026`. */
function slotText(row: { work_date: string; start_time: string; end_time: string }): string {
  return `${row.start_time}–${row.end_time} on ${humanDate(row.work_date)}`;
}

const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** The first and last date of the month a date falls in. */
function monthOf(date: string): { month: string; from: string; to: string } {
  const month = date.slice(0, 7);
  const [year, number] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year!, number!, 0)).getUTCDate();
  return { month, from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

/* -------------------------------------------------------------------------- */
/* Policy and usage                                                            */
/* -------------------------------------------------------------------------- */

export async function permissionPolicy(): Promise<PermissionPolicy> {
  const { permissionMinutesPerMonth } = await getHrSettings();
  return { enabled: permissionMinutesPerMonth > 0, monthlyMinutes: permissionMinutesPerMonth };
}

/** Minutes approved and pending in a month, leaving one request out (the one being decided). */
async function monthMinutes(
  db: Db,
  userId: number,
  month: { from: string; to: string },
  excludeId = 0,
): Promise<{ approved: number; pending: number }> {
  const sql = `SELECT COALESCE(SUM(CASE WHEN status = 'approved' THEN minutes END), 0) AS approved,
                      COALESCE(SUM(CASE WHEN status = 'pending'  THEN minutes END), 0) AS pending
                 FROM hr_permission_requests
                WHERE user_id = ? AND work_date BETWEEN ? AND ? AND id <> ?`;
  const params = [userId, month.from, month.to, excludeId];
  const row = db
    ? ((await db.execute<RowDataPacket[]>(sql, params))[0][0] as RowDataPacket | undefined)
    : await queryOne<RowDataPacket>(sql, params);
  return { approved: Number(row?.approved ?? 0), pending: Number(row?.pending ?? 0) };
}

/** One employee's month, for HR: the allowance, what is approved and asked for, what is left. */
export async function permissionUsage(userId: number, month?: string): Promise<PermissionUsage> {
  const bounds = monthOf(`${month ?? companyToday().slice(0, 7)}-01`);
  const [{ permissionMinutesPerMonth: limit }, used] = await Promise.all([
    getHrSettings(),
    monthMinutes(null, userId, bounds),
  ]);
  return {
    month: bounds.month,
    limitMinutes: limit,
    approvedMinutes: used.approved,
    pendingMinutes: used.pending,
    availableMinutes: limit - used.approved - used.pending,
  };
}

/* -------------------------------------------------------------------------- */
/* The rules                                                                   */
/* -------------------------------------------------------------------------- */

type Problem = { field: 'workDate' | 'startTime' | 'endTime' | 'form'; message: string };

export type PermissionDraft = { workDate: string; startTime: string; endTime: string };

/** The checks that need no lock: the allowance is on, the times, the date and the calendar. */
async function assessStatic(
  userId: number,
  draft: PermissionDraft,
  voice: Voice,
): Promise<{ minutes: number; limit: number; problems: Problem[] }> {
  const problems: Problem[] = [];
  const { permissionMinutesPerMonth: limit } = await getHrSettings();
  const today = companyToday();

  if (limit <= 0) {
    problems.push({
      field: 'form',
      message: voice.contactHr
        ? 'Permission is not available at the moment. Please contact HR.'
        : 'Permission is switched off: its monthly allowance is 0 in HR settings.',
    });
  }

  const minutes = toMinutes(draft.endTime) - toMinutes(draft.startTime);
  if (minutes <= 0) {
    problems.push({ field: 'endTime', message: 'The end time must be after the start time.' });
  } else if (minutes < PERMISSION_RULES.minMinutes) {
    problems.push({ field: 'endTime', message: `A permission is at least ${PERMISSION_RULES.minMinutes} minutes.` });
  }

  if (daysBetween(draft.workDate, today) > PERMISSION_RULES.maxBackdateDays) {
    problems.push({
      field: 'workDate',
      message: voice.contactHr
        ? `Permission can be asked for at most ${PERMISSION_RULES.maxBackdateDays} days back. Please contact HR for anything older.`
        : `Permission can be recorded at most ${PERMISSION_RULES.maxBackdateDays} days back.`,
    });
  }
  if (daysBetween(today, draft.workDate) > PERMISSION_RULES.maxAheadDays) {
    problems.push({
      field: 'workDate',
      message: `Permission can be asked for at most ${PERMISSION_RULES.maxAheadDays} days ahead.`,
    });
  }

  // A weekly off or a holiday needs no permission; nor does a day outside employment.
  const count = await countLeaveDays(userId, draft.workDate, draft.workDate, 'none');
  if (count.days === 0) {
    const excluded = count.excluded[0];
    const what =
      excluded?.reason === 'holiday'
        ? `a holiday${excluded.name ? ` (${excluded.name})` : ''}`
        : excluded?.reason === 'weekly_off'
          ? 'a weekly off'
          : excluded?.reason === 'not_employed'
            ? `outside ${voice.their} employment dates`
            : 'not a working day';
    problems.push({
      field: 'workDate',
      message: `${humanDate(draft.workDate)} is ${what}, so there is no permission to ask for.`,
    });
  }

  return { minutes: Math.max(0, minutes), limit, problems };
}

/**
 * The checks that depend on what else exists: leave that day, other permissions that
 * overlap, and the month's allowance. `countPending` — asking counts pending requests
 * (two cannot together promise minutes only one can have); approving counts only what
 * is approved.
 */
async function assessState(
  db: Db,
  userId: number,
  draft: PermissionDraft,
  minutes: number,
  limit: number,
  voice: Voice,
  options: { excludeId?: number; countPending: boolean },
): Promise<Problem[]> {
  const problems: Problem[] = [];
  const excludeId = options.excludeId ?? 0;

  // A day on leave (any part of it) is not a working day to ask hours off from.
  const leaveSql = `SELECT r.status, t.name AS type_name,
                           DATE_FORMAT(r.start_date, '%Y-%m-%d') AS start_date,
                           DATE_FORMAT(r.end_date, '%Y-%m-%d')   AS end_date
                      FROM hr_leave_requests r
                      JOIN hr_leave_types t ON t.id = r.leave_type_id
                     WHERE r.user_id = ? AND r.status IN ('pending','approved') AND t.kind = 'leave'
                       AND r.start_date <= ? AND r.end_date >= ?
                     ORDER BY r.start_date ASC LIMIT 1`;
  const leaveParams = [userId, draft.workDate, draft.workDate];
  const leave = db
    ? ((await db.execute<RowDataPacket[]>(leaveSql, leaveParams))[0][0] as RowDataPacket | undefined)
    : await queryOne<RowDataPacket>(leaveSql, leaveParams);
  if (leave) {
    problems.push({
      field: 'workDate',
      message: `${humanDate(draft.workDate)} is covered by ${voice.their} ${leave.status} ${leave.type_name} request for ${humanRange(
        String(leave.start_date),
        String(leave.end_date),
      )}.`,
    });
  }

  const overlaps = await selectRows(
    db,
    `${SELECT}
      WHERE p.user_id = ? AND p.work_date = ? AND p.status IN ('pending','approved')
        AND p.start_time < ? AND p.end_time > ? AND p.id <> ?
      ORDER BY p.start_time ASC LIMIT 1`,
    [userId, draft.workDate, `${draft.endTime}:00`, `${draft.startTime}:00`, excludeId],
  );
  const overlap = overlaps[0];
  if (overlap) {
    problems.push({
      field: 'startTime',
      message: `This overlaps ${voice.their} ${overlap.status} permission for ${slotText(overlap)}.`,
    });
  }

  if (limit > 0 && minutes > 0) {
    const bounds = monthOf(draft.workDate);
    const used = await monthMinutes(db, userId, bounds, excludeId);
    const taken = used.approved + (options.countPending ? used.pending : 0);
    if (taken + minutes > limit) {
      problems.push({
        field: 'form',
        message: voice.contactHr
          ? `This would take you past the permission allowance of ${durationText(limit)} a month. Please contact HR.`
          : `This would take them past the allowance of ${durationText(limit)} a month: ${durationText(taken)} ${
              options.countPending ? 'already approved or asked for' : 'already approved'
            } in ${monthName(bounds.month)}, and this is ${durationText(minutes)}.`,
      });
    }
  }

  return problems;
}

function refusal(problems: Problem[]): HttpError {
  const fieldErrors: Record<string, string> = {};
  for (const problem of problems) {
    if (problem.field !== 'form' && !fieldErrors[problem.field]) fieldErrors[problem.field] = problem.message;
  }
  return new HttpError(400, problems[0]?.message ?? 'That permission cannot be asked for.', {
    code: 'bad_request',
    fieldErrors,
    details: { problems: problems.map((problem) => problem.message) },
  });
}

/* -------------------------------------------------------------------------- */
/* Preview and asking                                                          */
/* -------------------------------------------------------------------------- */

/** The checks an application runs, reported rather than thrown. */
export async function previewPermission(
  userId: number,
  draft: PermissionDraft,
  voice: Voice = EMPLOYEE_VOICE,
): Promise<PermissionPreview> {
  const assessed = await assessStatic(userId, draft, voice);
  const problems = [...assessed.problems];
  problems.push(
    ...(await assessState(null, userId, draft, assessed.minutes, assessed.limit, voice, { countPending: true })),
  );
  return { minutes: assessed.minutes, problems: problems.map((problem) => problem.message) };
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ER_DUP_ENTRY';
}

export type PermissionApplyOptions = { creator?: Creator | null; approveNow?: boolean };

/**
 * Asks for permission. 201-shaped `{ request, deduplicated }`; a replay of the same
 * `clientKey` returns the first request. Order as in `applyForLeave`: the client key, the
 * static checks, then the locked transaction.
 */
export async function applyForPermission(
  userId: number,
  input: PermissionDraft & { reason: string; clientKey: string },
  options: PermissionApplyOptions = {},
): Promise<{ request: PermissionRequest; deduplicated: boolean }> {
  const creator = options.creator ?? null;
  const voice = creator ? HR_VOICE : EMPLOYEE_VOICE;

  const replay = await findByClientKey(userId, input.clientKey);
  if (replay) return { request: toRecord(replay), deduplicated: true };

  const assessed = await assessStatic(userId, input, voice);
  if (assessed.problems.length > 0) throw refusal(assessed.problems);

  let outcome: { id: number; deduplicated: boolean };
  try {
    outcome = await withTransaction(async (connection) => {
      if (!(await lockEmployee(connection, userId))) {
        throw notFound(creator ? 'Employee not found.' : 'Your account could not be found. Please sign in again.');
      }
      const raced = await findByClientKey(userId, input.clientKey, connection);
      if (raced) return { id: raced.id, deduplicated: true };

      const problems = await assessState(connection, userId, input, assessed.minutes, assessed.limit, voice, {
        countPending: true,
      });
      if (problems.length > 0) throw refusal(problems);

      const [result] = await connection.execute<ResultSetHeader>(
        `INSERT INTO hr_permission_requests
           (user_id, work_date, start_time, end_time, minutes, reason, status, client_key,
            created_via, created_by_account_id, created_by_name)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
        [
          userId,
          input.workDate,
          `${input.startTime}:00`,
          `${input.endTime}:00`,
          assessed.minutes,
          input.reason,
          input.clientKey,
          ...creatorValues(creator),
        ],
      );
      return { id: result.insertId, deduplicated: false };
    });
  } catch (error) {
    if (isDuplicateKey(error)) {
      const winner = await findByClientKey(userId, input.clientKey);
      if (winner) return { request: toRecord(winner), deduplicated: true };
    }
    throw error;
  }

  const row = (await findRow(outcome.id))!;
  if (!outcome.deduplicated) {
    // Who decides it is its workflow's (phase 6); loaded lazily, as the engine calls back here.
    const { startWorkflowQuietly } = await import('../workflow/workflow.engine');
    await startWorkflowQuietly('permission_request', row.id);
    logger.info('HR permission requested', {
      userId,
      id: row.id,
      minutes: row.minutes,
      onBehalfOf: creator ? { accountId: creator.accountId } : undefined,
    });
    const slot = `${slotText(row)} · ${durationText(Number(row.minutes))}`;
    // The manager plans around it; HR decides it on the website.
    if (row.manager_id) {
      await notifyHr({
        userIds: [row.manager_id],
        kind: 'permission_submitted',
        title: creator
          ? `Permission for ${row.employee_name}, added by ${creator.name}`
          : `Permission request from ${row.employee_name}`,
        body: `${slot}. ${options.approveNow ? 'Approved by HR.' : 'HR will decide on it.'}`,
        entityType: 'permission_request',
        entityId: row.id,
      });
    }
    if (creator && !options.approveNow) await announceAddedPermission(toRecord(row), creator);
  }
  return { request: toRecord(row), deduplicated: outcome.deduplicated };
}

/**
 * Tells the employee HR asked for a permission for them. Also sent by the route when an
 * "approve now" is refused, since the approval's notice will then not come.
 */
export async function announceAddedPermission(request: PermissionRequest, creator: Creator): Promise<void> {
  await notifyHr({
    userIds: [request.userId],
    kind: 'added_for_you',
    title: `${creator.name} added a permission for you`,
    body: `${request.startTime}–${request.endTime} on ${humanDate(request.workDate)} · ${durationText(
      request.minutes,
    )}. HR will decide on it.`,
    entityType: 'permission_request',
    entityId: request.id,
  });
}

/* -------------------------------------------------------------------------- */
/* Withdrawing                                                                 */
/* -------------------------------------------------------------------------- */

/** The employee withdraws their own: pending, or approved for a later day. */
export async function cancelPermission(userId: number, id: number): Promise<PermissionRequest> {
  const current = await findRow(id);
  if (!current || current.user_id !== userId) throw notFound('Permission request not found.');

  const approved = await execute(
    `UPDATE hr_permission_requests SET status = 'cancelled', cancelled_at = NOW()
      WHERE id = ? AND user_id = ? AND status = 'approved' AND work_date > ${LOCAL_TODAY}`,
    [id, userId],
  );
  let was: 'approved' | 'pending' | null = approved.affectedRows > 0 ? 'approved' : null;
  if (!was) {
    const pending = await execute(
      `UPDATE hr_permission_requests SET status = 'cancelled', cancelled_at = NOW()
        WHERE id = ? AND user_id = ? AND status = 'pending'`,
      [id, userId],
    );
    was = pending.affectedRows > 0 ? 'pending' : null;
  }

  const after = (await findRow(id))!;
  if (!was) {
    if (after.status === 'cancelled') throw badRequest('That request is already cancelled.');
    if (after.status === 'approved') {
      throw badRequest('This permission is for today or an earlier day, so it can no longer be cancelled here. Please contact HR.');
    }
    throw badRequest('That request has already been decided.');
  }

  logger.info('HR permission cancelled', { userId, id, was });
  const { cancelWorkflowQuietly } = await import('../workflow/workflow.engine');
  await cancelWorkflowQuietly('permission_request', id, after.employee_name);
  if (was === 'approved') {
    await rejudgeDay(userId, after.work_date);
    if (after.manager_id) {
      await notifyHr({
        userIds: [after.manager_id],
        kind: 'permission_cancelled',
        title: `${after.employee_name} cancelled an approved permission`,
        body: `${slotText(after)} is no longer booked.`,
        entityType: 'permission_request',
        entityId: id,
      });
    }
  }
  return toRecord(after);
}

/* -------------------------------------------------------------------------- */
/* Deciding                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Approves or rejects a pending request. HR's, on the website; WHO may decide is the
 * route's check. An approval re-checks, under the employee's lock, that the day is still
 * free of leave and of other approved permission, and that the APPROVED minutes stay within
 * the month's allowance — then re-judges the day.
 */
export async function decidePermission(
  id: number,
  decision: 'approve' | 'reject',
  reviewer: Reviewer,
  note: string | null,
): Promise<PermissionRequest> {
  const current = await findRow(id);
  if (!current) throw notFound('Permission request not found.');

  if (decision === 'approve') {
    await withTransaction(async (connection) => {
      await lockEmployee(connection, current.user_id);
      const row = await findRow(id, connection);
      if (!row || row.status !== 'pending') throw badRequest('That request has already been decided.');

      const { permissionMinutesPerMonth: limit } = await getHrSettings();
      const problems = await assessState(
        connection,
        row.user_id,
        { workDate: row.work_date, startTime: row.start_time, endTime: row.end_time },
        Number(row.minutes),
        limit,
        HR_VOICE,
        { excludeId: id, countPending: false },
      );
      // Switched off since it was asked for: there is no allowance to approve it from.
      if (limit <= 0) {
        problems.unshift({ field: 'form', message: 'Permission is switched off: its monthly allowance is 0 in HR settings.' });
      }
      if (problems.length > 0) {
        throw new HttpError(400, problems[0]!.message, {
          code: 'bad_request',
          details: { problems: problems.map((problem) => problem.message) },
        });
      }

      const [moved] = await connection.execute<ResultSetHeader>(
        `UPDATE hr_permission_requests
            SET status = 'approved', reviewed_by = ?, reviewer_type = ?, reviewer_name = ?,
                reviewed_at = NOW(), review_note = ?
          WHERE id = ? AND status = 'pending'`,
        [reviewer.id, reviewer.type, reviewer.name ? reviewer.name.slice(0, 120) : null, note, id],
      );
      if (moved.affectedRows === 0) throw badRequest('That request has already been decided.');
    });
  } else {
    const moved = await execute(
      `UPDATE hr_permission_requests
          SET status = 'rejected', reviewed_by = ?, reviewer_type = ?, reviewer_name = ?,
              reviewed_at = NOW(), review_note = ?
        WHERE id = ? AND status = 'pending'`,
      [reviewer.id, reviewer.type, reviewer.name ? reviewer.name.slice(0, 120) : null, note, id],
    );
    if (moved.affectedRows === 0) throw badRequest('That request has already been decided.');
  }

  const after = (await findRow(id))!;
  if (decision === 'approve') await rejudgeDay(after.user_id, after.work_date);

  const subject =
    after.created_via === 'on_behalf'
      ? `The permission ${after.created_by_name ?? 'HR'} added for you`
      : 'Your permission request';
  await notifyHr({
    userIds: [after.user_id],
    kind: decision === 'approve' ? 'permission_approved' : 'permission_rejected',
    title: decision === 'approve' ? 'Permission approved' : 'Permission not approved',
    body: `${subject} for ${slotText(after)} was ${decision === 'approve' ? 'approved' : 'not approved'}${
      note ? `: ${note}` : '.'
    }`,
    entityType: 'permission_request',
    entityId: id,
  });

  logger.info(`HR permission ${decision === 'approve' ? 'approved' : 'rejected'}`, {
    id,
    userId: after.user_id,
    reviewerType: reviewer.type,
  });
  return toRecord(after);
}

/* -------------------------------------------------------------------------- */
/* Lists                                                                       */
/* -------------------------------------------------------------------------- */

export type PermissionFilters = {
  userId?: number;
  status?: PermissionStatus | 'all';
  q?: string;
  /**
   * newest — newest first (an employee's own history).
   * queue  — pending first, oldest first within them; decided ones after, newest first.
   */
  order: 'newest' | 'queue';
};

const likeTerm = (q: string) => `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

function conditions(filters: Omit<PermissionFilters, 'order'>): { where: string; params: SqlParam[] } {
  const parts: string[] = [];
  const params: SqlParam[] = [];
  if (filters.userId) {
    parts.push('p.user_id = ?');
    params.push(filters.userId);
  }
  if (filters.status && filters.status !== 'all') {
    parts.push('p.status = ?');
    params.push(filters.status);
  }
  if (filters.q) {
    parts.push('(u.name LIKE ? OR u.employee_code LIKE ? OR u.email LIKE ?)');
    const term = likeTerm(filters.q);
    params.push(term, term, term);
  }
  return { where: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '', params };
}

export async function listPermissions(
  filters: PermissionFilters,
  paging: { page: number; pageSize: number },
): Promise<Page<PermissionRequest>> {
  const { where, params } = conditions(filters);
  const count = await queryOne<RowDataPacket & { total: number }>(
    `SELECT COUNT(*) AS total FROM hr_permission_requests p JOIN hr_users u ON u.id = p.user_id ${where}`,
    params,
  );
  const order =
    filters.order === 'queue'
      ? `(p.status = 'pending') DESC, CASE WHEN p.status = 'pending' THEN p.created_at END ASC, p.created_at DESC, p.id DESC`
      : 'p.created_at DESC, p.id DESC';
  // LIMIT/OFFSET interpolated: Zod-validated positive integers, pageSize capped at 100.
  const rows = await query<Row>(
    `${SELECT} ${where} ORDER BY ${order}
      LIMIT ${Number(paging.pageSize)} OFFSET ${Number((paging.page - 1) * paging.pageSize)}`,
    params,
  );
  return { items: rows.map(toRecord), total: Number(count?.total ?? 0), page: paging.page, pageSize: paging.pageSize };
}

/** HR's badge. */
export async function countPendingPermissions(): Promise<number> {
  const row = await queryOne<RowDataPacket & { total: number }>(
    `SELECT COUNT(*) AS total FROM hr_permission_requests WHERE status = 'pending'`,
  );
  return Number(row?.total ?? 0);
}
