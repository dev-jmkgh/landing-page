import { execute, query, queryOne, type RowDataPacket } from '../../../db/pool';
import { logger } from '../../../utils/logger';
import type { Page } from '../hr.schema';
import { notifyHr } from '../notifications/hrNotifications.repository';
import { createdFields, creatorValues, type CreatedVia, type Creator } from '../onBehalf';
import {
  COMPANY_UTC_OFFSET,
  LOCAL_TODAY,
  type Regularisation,
  type RegularisationStatus,
} from './attendance.schema';

/**
 * Regularisation: asking for a missing punch to be corrected.
 *
 * The request is a record in its own right, not an edit queued against the day. It is
 * raised, it waits, it is decided with a reason, and all of that survives the
 * attendance row being changed — so the question "why does this day say 09:00 when the
 * app never saw a punch?" always has an answer.
 *
 * An approval WRITES the correction and marks the day `source = 'regularisation'`, so a
 * corrected day is permanently distinguishable from one somebody actually punched.
 */

/**
 * How far back a correction may reach.
 *
 * Thirty days, because payroll closes and a correction to a period already paid is not
 * a self-service action — it is a conversation with HR. Without a bound this endpoint
 * would let somebody fill in a year of absences.
 */
export const MAX_BACKDATE_DAYS = 30;

interface Row extends RowDataPacket {
  id: number;
  user_id: number;
  employee_name?: string;
  employee_code?: string;
  work_date: string;
  requested_check_in_at: Date | string | null;
  requested_check_out_at: Date | string | null;
  reason: string;
  status: RegularisationStatus;
  reviewed_at: Date | string | null;
  review_note: string | null;
  reviewer_name: string | null;
  created_via: CreatedVia;
  created_by_name: string | null;
  created_at: Date | string;
}

const iso = (v: Date | string | null) => (v ? new Date(v).toISOString() : null);

function toRecord(row: Row): Regularisation {
  return {
    id: row.id,
    userId: row.user_id,
    employeeName: row.employee_name,
    employeeCode: row.employee_code,
    workDate: String(row.work_date),
    requestedCheckInAt: iso(row.requested_check_in_at),
    requestedCheckOutAt: iso(row.requested_check_out_at),
    reason: row.reason,
    status: row.status,
    reviewedAt: iso(row.reviewed_at),
    reviewNote: row.review_note,
    reviewerName: row.reviewer_name,
    ...createdFields(row),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/*
 * `work_date` is formatted in SQL for the reason given in attendance.service: a bare
 * DATE read through a UTC-pinned driver becomes midnight UTC and can render as the
 * previous day.
 */
const SELECT = `
  SELECT r.id, r.user_id,
         u.name AS employee_name, u.employee_code,
         DATE_FORMAT(r.work_date, '%Y-%m-%d') AS work_date,
         r.requested_check_in_at, r.requested_check_out_at,
         r.reason, r.status, r.reviewed_at, r.review_note, r.reviewer_name,
         r.created_via, r.created_by_name, r.created_at
    FROM hr_regularisations r
    JOIN hr_users u ON u.id = r.user_id
`;

export type RaiseInput = {
  workDate: string;
  /** Local wall clock `HH:MM` on `workDate`, or null to leave that punch alone. */
  checkInAt: string | null;
  checkOutAt: string | null;
  reason: string;
};

export type RaiseResult =
  | { ok: true; request: Regularisation }
  | { ok: false; reason: 'future_date' | 'too_old' | 'already_open' };

/**
 * Raises a request.
 *
 * The two date guards are enforced in SQL against the LOCAL date rather than compared
 * in Node. `LOCAL_TODAY` is the company's calendar day; a Node-side `new Date()` is the
 * server's, and the two differ for five and a half hours out of every twenty-four.
 */
export async function raise(
  userId: number,
  input: RaiseInput,
  /** HR raising it for the employee on the website (migration 044). */
  options: { creator?: Creator | null; approveNow?: boolean } = {},
): Promise<RaiseResult> {
  const creator = options.creator ?? null;
  const bounds = await queryOne<RowDataPacket & { is_future: number; is_too_old: number }>(
    `SELECT (? > ${LOCAL_TODAY}) AS is_future,
            (? < DATE_SUB(${LOCAL_TODAY}, INTERVAL ? DAY)) AS is_too_old`,
    [input.workDate, input.workDate, MAX_BACKDATE_DAYS],
  );

  if (Number(bounds?.is_future) === 1) return { ok: false, reason: 'future_date' };
  if (Number(bounds?.is_too_old) === 1) return { ok: false, reason: 'too_old' };

  /*
   * One OPEN request per day. MySQL has no partial unique index, so this is a read
   * before the write — and a race here is benign: the worst case is two pending
   * requests for one day, which an approver sees together and decides once. Enforcing
   * it with a unique key instead would wrongly block a resubmission after a rejection.
   */
  const open = await queryOne<RowDataPacket & { total: number }>(
    `SELECT COUNT(*) AS total FROM hr_regularisations
      WHERE user_id = ? AND work_date = ? AND status = 'pending'`,
    [userId, input.workDate],
  );
  if (Number(open?.total ?? 0) > 0) return { ok: false, reason: 'already_open' };

  /*
   * The times arrive as the company's WALL CLOCK ("09:00" on the work date) and are
   * stored as UTC, like every other DATETIME in the module.
   *
   * An earlier revision stored the wall clock as-is. The pool reads DATETIME as UTC, so
   * a corrected 09:00 check-in was read back as 09:00Z — 14:30 in the app — and an
   * approval wrote a session five and a half hours late. Migration 031 converts the
   * rows written that way.
   */
  const result = await execute(
    `INSERT INTO hr_regularisations
       (user_id, work_date, requested_check_in_at, requested_check_out_at, reason,
        created_via, created_by_account_id, created_by_name)
     VALUES (?, ?,
             CASE WHEN ? IS NULL THEN NULL
                  ELSE CONVERT_TZ(CAST(CONCAT(?, ' ', ?) AS DATETIME), '${COMPANY_UTC_OFFSET}', '+00:00') END,
             CASE WHEN ? IS NULL THEN NULL
                  ELSE CONVERT_TZ(CAST(CONCAT(?, ' ', ?) AS DATETIME), '${COMPANY_UTC_OFFSET}', '+00:00') END,
             ?, ?, ?, ?)`,
    [
      userId,
      input.workDate,
      input.checkInAt,
      input.workDate,
      input.checkInAt ? `${input.checkInAt}:00` : null,
      input.checkOutAt,
      input.workDate,
      input.checkOutAt ? `${input.checkOutAt}:00` : null,
      input.reason,
      ...creatorValues(creator),
    ],
  );

  logger.info('HR regularisation raised', {
    userId,
    workDate: input.workDate,
    onBehalfOf: creator ? { accountId: creator.accountId } : undefined,
  });

  const request = toRecord((await queryOne<Row>(`${SELECT} WHERE r.id = ?`, [result.insertId]))!);

  // Who decides it is its workflow's (phase 6); loaded lazily, as the engine calls back here.
  const { startWorkflowQuietly } = await import('../workflow/workflow.engine');
  await startWorkflowQuietly('regularisation', request.id);

  // Raised for them: told, unless it is approved at once (the approval's notice says so).
  if (creator && !options.approveNow) await announceRaisedForYou(request, creator);

  return { ok: true, request };
}

/**
 * Tells the employee HR raised a correction for them. Also sent by the route when an
 * "approve now" is refused, since the approval's notice will then not come.
 */
export async function announceRaisedForYou(request: Regularisation, creator: Creator): Promise<void> {
  await notifyHr({
    userIds: [request.userId],
    kind: 'added_for_you',
    title: `${creator.name} raised an attendance correction for you`,
    body: `For ${request.workDate}. HR will decide on it.`,
    entityType: 'regularisation',
    entityId: request.id,
  });
}

/** One page of an employee's own requests, newest first. */
export async function listForUser(
  userId: number,
  paging: { page: number; pageSize: number } = { page: 1, pageSize: 20 },
): Promise<Page<Regularisation>> {
  const count = await queryOne<RowDataPacket & { total: number }>(
    'SELECT COUNT(*) AS total FROM hr_regularisations WHERE user_id = ?',
    [userId],
  );
  // LIMIT/OFFSET interpolated: Zod-validated positive integers capped at 100.
  const rows = await query<Row>(
    `${SELECT} WHERE r.user_id = ? ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${Number(paging.pageSize)} OFFSET ${Number((paging.page - 1) * paging.pageSize)}`,
    [userId],
  );
  return {
    items: rows.map(toRecord),
    total: Number(count?.total ?? 0),
    page: paging.page,
    pageSize: paging.pageSize,
  };
}

/** One page of the admin queue: pending first, oldest first within it. */
export async function listQueue(
  status: RegularisationStatus | 'all',
  paging: { page: number; pageSize: number } = { page: 1, pageSize: 25 },
): Promise<Page<Regularisation>> {
  const where = status === 'all' ? '' : 'WHERE r.status = ?';
  const params = status === 'all' ? [] : [status];
  const count = await queryOne<RowDataPacket & { total: number }>(
    `SELECT COUNT(*) AS total FROM hr_regularisations r ${where}`,
    params,
  );
  const rows = await query<Row>(
    `${SELECT}
      ${where}
      ORDER BY (r.status = 'pending') DESC, r.created_at ASC, r.id ASC
      LIMIT ${Number(paging.pageSize)} OFFSET ${Number((paging.page - 1) * paging.pageSize)}`,
    params,
  );
  return {
    items: rows.map(toRecord),
    total: Number(count?.total ?? 0),
    page: paging.page,
    pageSize: paging.pageSize,
  };
}

export async function findById(id: number): Promise<Regularisation | null> {
  const row = await queryOne<Row>(`${SELECT} WHERE r.id = ?`, [id]);
  return row ? toRecord(row) : null;
}

/**
 * A refusal carries the sentence to show: `not_pending` when somebody decided first,
 * `incomplete` when the correction cannot be turned into a working session (see `approve`).
 */
export type DecisionResult = { ok: true } | { ok: false; reason: 'not_pending' | 'incomplete'; message: string };

const ALREADY_DECIDED = { ok: false, reason: 'not_pending', message: 'That request has already been decided.' } as const;

/** `09:00` on the company clock, for a UTC instant. */
function wallClock(at: Date): string {
  const local = new Date(at.getTime() + 330 * 60_000);
  return local.toISOString().slice(11, 16);
}

/** "Your correction", or — raised for them by HR — "The correction Asha raised for you". */
function correctionSubject(request: Regularisation): string {
  return request.createdVia === 'on_behalf'
    ? `The correction ${request.createdByName ?? 'HR'} raised for you`
    : 'Your correction';
}

/**
 * Who decided. `type` names the id space: 'admin' is the admin portal's actor, 'manager'
 * an hr_users id deciding for their team in the app.
 */
export type Reviewer = { type: 'admin' | 'manager'; id: number | null; name: string | null };

/**
 * Approves a request and WRITES the correction.
 *
 * The correction is written as a SESSION, not as bare columns on the day.
 *
 * That matters since migration 019. The day's totals are DERIVED from its sessions and
 * recomputed on every punch, so a correction applied only to `hr_attendance` would
 * show hours with no sessions behind them — and the employee's very next check-in
 * would recompute the day from the sessions that exist and silently wipe it.
 *
 * Both statements are guarded so neither can apply twice: the request moves only
 * `WHERE status = 'pending'`, and the day is upserted in one statement. Two approvers
 * clicking together means the second updates zero rows and is told so.
 */
export async function approve(
  id: number,
  reviewer: Reviewer,
  note: string | null,
): Promise<DecisionResult> {
  const pending = await findById(id);
  if (!pending || pending.status !== 'pending') return ALREADY_DECIDED;

  /*
   * BOTH ENDS OF THE SESSION, worked out before anything is written. A correction may give
   * only one time — "I forgot to check out; I left at 18:00" — and the other end is the one
   * the day already has: its first check-in, or its last check-out. Written with a NULL
   * start, the session insert failed after the request had already been marked approved,
   * leaving an approved correction with nothing behind it. Now a correction that cannot
   * make a whole session is refused, and stays pending, with the reason.
   */
  const existing = await queryOne<
    RowDataPacket & { first_in: Date | string | null; last_out: Date | string | null; open_sessions: number | string | null }
  >(
    `SELECT MIN(s.started_at) AS first_in, MAX(s.ended_at) AS last_out, SUM(s.ended_at IS NULL) AS open_sessions
       FROM hr_attendance a
       JOIN hr_attendance_sessions s ON s.attendance_id = a.id
      WHERE a.user_id = ? AND a.work_date = ?`,
    [pending.userId, pending.workDate],
  );
  const inAt = pending.requestedCheckInAt
    ? new Date(pending.requestedCheckInAt)
    : existing?.first_in
      ? new Date(existing.first_in)
      : null;
  const outAt = pending.requestedCheckOutAt
    ? new Date(pending.requestedCheckOutAt)
    : existing?.last_out && Number(existing.open_sessions ?? 0) === 0
      ? new Date(existing.last_out)
      : null;

  if (!inAt) {
    return {
      ok: false,
      reason: 'incomplete',
      message: `There is no check-in on ${pending.workDate} to go with this check-out time. It needs a check-in time too: reject it and raise one with both times.`,
    };
  }
  if (!outAt) {
    return {
      ok: false,
      reason: 'incomplete',
      message: `There is no finished check-out on ${pending.workDate} to go with this check-in time. It needs a check-out time too: reject it and raise one with both times.`,
    };
  }
  if (outAt.getTime() <= inAt.getTime()) {
    return {
      ok: false,
      reason: 'incomplete',
      message: `The check-out (${wallClock(outAt)}) would be at or before the check-in (${wallClock(inAt)}). A shift past midnight cannot be corrected this way; correct the day on the attendance page instead.`,
    };
  }

  const moved = await execute(
    `UPDATE hr_regularisations
        SET status = 'approved', reviewed_by = ?, reviewer_type = ?, reviewer_name = ?,
            reviewed_at = NOW(), review_note = ?
      WHERE id = ? AND status = 'pending'`,
    [reviewer.id, reviewer.type, reviewer.name, note, id],
  );

  if (moved.affectedRows === 0) return ALREADY_DECIDED;

  const request = (await findById(id)) ?? pending;

  /*
   * Upsert the day, because it may or may not exist: a forgotten check-OUT leaves a row
   * to patch, a wholly missed day leaves nothing.
   */
  await execute(
    `INSERT INTO hr_attendance
       (user_id, work_date, work_mode, source, status, note)
     SELECT ?, ?, u.work_mode, 'regularisation', 'present', ?
       FROM hr_users u WHERE u.id = ?
     ON DUPLICATE KEY UPDATE source = 'regularisation', note = VALUES(note)`,
    [
      request.userId,
      request.workDate,
      `Regularised: ${request.reason}`.slice(0, 500),
      request.userId,
    ],
  );

  const day = await queryOne<RowDataPacket & { id: number }>(
    'SELECT id FROM hr_attendance WHERE user_id = ? AND work_date = ? LIMIT 1',
    [request.userId, request.workDate],
  );

  /*
   * One corrected session for the day.
   *
   * Existing sessions for that date are cleared first, so approving a correction twice
   * — or correcting a day that already held a partial punch — cannot leave two
   * overlapping sessions that both count toward the total. The request IS the record
   * of what was asked for; the session is simply what it resolved to.
   */
  await execute('DELETE FROM hr_attendance_sessions WHERE attendance_id = ?', [day!.id]);

  await execute(
    `INSERT INTO hr_attendance_sessions
       (attendance_id, user_id, started_at, ended_at, minutes, source)
     VALUES (?, ?, ?, ?,
             CASE WHEN ? IS NULL OR ? IS NULL THEN NULL
                  ELSE GREATEST(0, TIMESTAMPDIFF(MINUTE, ?, ?)) END,
             'regularisation')`,
    [
      day!.id,
      request.userId,
      inAt,
      outAt,
      inAt,
      outAt,
      inAt,
      outAt,
    ],
  );

  /*
   * Re-derive the day from the session just written. Imported lazily because
   * `attendance.service` imports nothing from here — a static import in both
   * directions would be a cycle.
   */
  const { recomputeDayFor } = await import('./attendance.service');
  await recomputeDayFor(request.userId, request.workDate);

  await notifyHr({
    userIds: [request.userId],
    kind: 'regularisation_approved',
    title: 'Attendance correction approved',
    body: `${correctionSubject(request)} for ${request.workDate} was approved${note ? `: ${note}` : '.'}`,
    entityType: 'regularisation',
    entityId: id,
  });

  logger.info('HR regularisation approved', { id, userId: request.userId });
  return { ok: true };
}

export async function reject(
  id: number,
  reviewer: Reviewer,
  note: string | null,
): Promise<DecisionResult> {
  const result = await execute(
    `UPDATE hr_regularisations
        SET status = 'rejected', reviewed_by = ?, reviewer_type = ?, reviewer_name = ?,
            reviewed_at = NOW(), review_note = ?
      WHERE id = ? AND status = 'pending'`,
    [reviewer.id, reviewer.type, reviewer.name, note, id],
  );

  if (result.affectedRows === 0) return ALREADY_DECIDED;

  const request = await findById(id);
  if (request) {
    await notifyHr({
      userIds: [request.userId],
      kind: 'regularisation_rejected',
      title: 'Attendance correction not approved',
      body: `${correctionSubject(request)} for ${request.workDate} was not approved${note ? `: ${note}` : '.'}`,
      entityType: 'regularisation',
      entityId: id,
    });
  }

  logger.info('HR regularisation rejected', { id });
  return { ok: true };
}

export async function pendingCount(): Promise<number> {
  const row = await queryOne<RowDataPacket & { total: number }>(
    `SELECT COUNT(*) AS total FROM hr_regularisations WHERE status = 'pending'`,
  );
  return Number(row?.total ?? 0);
}
