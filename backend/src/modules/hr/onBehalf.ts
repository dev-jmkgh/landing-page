import type { Request } from 'express';
import { queryOne, type RowDataPacket } from '../../db/pool';
import { badRequest, conflict, notFound } from '../../utils/httpError';

/**
 * Requests HR raises FOR an employee (migration 044, phase 4 of docs/unified-platform.md).
 *
 * The employee stays the owner of the request — it is theirs, it counts against their
 * balance, it shows in their app — and these columns record who actually filled it in:
 *
 *   created_via            'self' (the employee, in the app) or 'on_behalf' (HR, on the website)
 *   created_by_account_id  the account that raised it, or null for 'self'
 *   created_by_name        that person's name when they raised it — a record that outlives
 *                          the account, like `reviewer_name`
 *
 * Raising something for an employee is not approving it. It waits for a decision like any
 * request, unless the person raising it also holds the approve permission and asks for it
 * to be approved at once (`approveNow`), which is then audited as a separate decision.
 */

export type CreatedVia = 'self' | 'on_behalf';

/** Who filled in a request raised on an employee's behalf. */
export type Creator = { accountId: number | null; name: string };

/** The three column values for an INSERT: `created_via, created_by_account_id, created_by_name`. */
export function creatorValues(creator: Creator | null | undefined): [CreatedVia, number | null, string | null] {
  if (!creator) return ['self', null, null];
  return ['on_behalf', creator.accountId, creator.name.trim().slice(0, 120) || 'HR'];
}

/** The two fields every request record carries. */
export type CreatedFields = { createdVia: CreatedVia; createdByName: string | null };

export function createdFields(row: { created_via?: string | null; created_by_name?: string | null }): CreatedFields {
  const onBehalf = row.created_via === 'on_behalf';
  return { createdVia: onBehalf ? 'on_behalf' : 'self', createdByName: onBehalf ? (row.created_by_name ?? null) : null };
}

/** The signed-in administrator, as the creator of what they raise. */
export function creatorFrom(request: Request): Creator {
  return { accountId: request.accountId ?? null, name: request.actor?.name ?? 'HR' };
}

export type OnBehalfTarget = { id: number; name: string; employeeCode: string };

/**
 * The employee a request is being raised for, or the refusal HR should read. A deleted
 * employee is kept for their history but takes nothing new; an account still waiting for
 * approval (or rejected) has no working life here yet. A switched-off account may still be
 * on the books — on notice, say — so it is allowed; the calendar refuses days outside their
 * employment dates on its own.
 */
export async function onBehalfTarget(userId: number): Promise<OnBehalfTarget> {
  const row = await queryOne<
    RowDataPacket & { id: number; name: string; employee_code: string; approval_status: string; deleted_at: unknown }
  >('SELECT id, name, employee_code, approval_status, deleted_at FROM hr_users WHERE id = ? LIMIT 1', [userId]);
  if (!row) throw notFound('Employee not found.');
  if (row.deleted_at) {
    throw conflict(`${row.name} has been deleted, so nothing new can be raised for them.`, 'employee_deleted');
  }
  if (row.approval_status !== 'approved') {
    throw badRequest(`${row.name}'s account has not been approved, so nothing can be raised for them yet.`);
  }
  return { id: row.id, name: row.name, employeeCode: row.employee_code };
}
