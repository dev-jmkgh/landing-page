import { execute, query, queryOne, type RowDataPacket, type SqlParam } from '../../../db/pool';
import { badRequest, conflict, notFound } from '../../../utils/httpError';
import { companyToday, daysBetween } from '../calendar/calendar.service';
import type { Page } from '../hr.schema';

/**
 * The reporting hierarchy (migration 045, phase 5 of docs/unified-platform.md).
 *
 *   - THE CHAIN. `hr_users.manager_id` is the direct reporting manager; the levels above
 *     are the managers' managers. Cycles are refused where a manager is set
 *     (people.service), and every walk here is bounded anyway.
 *   - DEPARTMENT HEADS. `hr_departments.head_user_id`.
 *   - STAND-INS. `approver_delegations`: for a stretch of days, someone else may act on an
 *     approver's approvals as well as them. By ACCOUNT, because approvers include HR staff
 *     with no HR app profile. One level only: a stand-in's own stand-in does not inherit.
 *
 * The workflow engine asks these questions; the admin pages and the self-service pages
 * show the answers.
 */

/** Furthest any walk up a reporting line goes. */
export const MAX_CHAIN_LEVELS = 10;

export type ChainLink = {
  userId: number;
  accountId: number | null;
  name: string;
  employeeCode: string;
  /** Approved, switched on, not deleted, and their account is switched on: they can act. */
  usable: boolean;
};

interface PersonRow extends RowDataPacket {
  id: number;
  account_id: number | null;
  name: string;
  employee_code: string;
  manager_id: number | null;
  department_id: number | null;
  approval_status: string;
  is_active: number;
  deleted_at: Date | string | null;
  account_status: string | null;
}

const PERSON_SELECT = `
  SELECT u.id, u.account_id, u.name, u.employee_code, u.manager_id, u.department_id,
         u.approval_status, u.is_active, u.deleted_at, a.status AS account_status
    FROM hr_users u
    LEFT JOIN accounts a ON a.id = u.account_id
`;

function usable(row: PersonRow): boolean {
  return (
    row.approval_status === 'approved' &&
    Number(row.is_active) === 1 &&
    row.deleted_at === null &&
    row.account_id !== null &&
    row.account_status === 'active'
  );
}

function toLink(row: PersonRow): ChainLink {
  return {
    userId: row.id,
    accountId: row.account_id === null ? null : Number(row.account_id),
    name: row.name,
    employeeCode: row.employee_code,
    usable: usable(row),
  };
}

async function person(userId: number): Promise<PersonRow | null> {
  return queryOne<PersonRow>(`${PERSON_SELECT} WHERE u.id = ? LIMIT 1`, [userId]);
}

/**
 * The managers above an employee, nearest first: [their manager, that manager's manager,
 * …], at most `levels`. Stops at the top, at a deleted manager, or at a repeat.
 */
export async function managerChain(userId: number, levels = MAX_CHAIN_LEVELS): Promise<ChainLink[]> {
  const chain: ChainLink[] = [];
  const seen = new Set<number>([userId]);
  let current = await person(userId);
  while (current?.manager_id && chain.length < Math.min(levels, MAX_CHAIN_LEVELS)) {
    const managerId = Number(current.manager_id);
    if (seen.has(managerId)) break;
    seen.add(managerId);
    const manager = await person(managerId);
    if (!manager || manager.deleted_at !== null) break;
    chain.push(toLink(manager));
    current = manager;
  }
  return chain;
}

/** The head of the employee's department, or null. Never the employee themselves. */
export async function departmentHeadOf(userId: number): Promise<ChainLink | null> {
  const row = await queryOne<PersonRow>(
    `${PERSON_SELECT}
      JOIN hr_departments d ON d.head_user_id = u.id
      JOIN hr_users s ON s.department_id = d.id
     WHERE s.id = ? AND u.id <> ? LIMIT 1`,
    [userId, userId],
  );
  return row && row.deleted_at === null ? toLink(row) : null;
}

/** The HR profile behind an account, if it has one: the employee a self-service request is for. */
export async function hrProfileOfAccount(
  accountId: number,
): Promise<{ id: number; name: string; employeeCode: string } | null> {
  const row = await queryOne<RowDataPacket & { id: number; name: string; employee_code: string }>(
    `SELECT id, name, employee_code FROM hr_users
      WHERE account_id = ? AND deleted_at IS NULL AND approval_status = 'approved' LIMIT 1`,
    [accountId],
  );
  return row ? { id: row.id, name: row.name, employeeCode: row.employee_code } : null;
}

export async function accountOfHrUser(userId: number): Promise<number | null> {
  const row = await queryOne<RowDataPacket & { account_id: number | null }>('SELECT account_id FROM hr_users WHERE id = ?', [
    userId,
  ]);
  return row?.account_id === null || row?.account_id === undefined ? null : Number(row.account_id);
}

/* -------------------------------------------------------------------------- */
/* The org tree, a level at a time                                             */
/* -------------------------------------------------------------------------- */

export type ReportEntry = {
  userId: number;
  name: string;
  employeeCode: string;
  departmentName: string | null;
  designationName: string | null;
  isActive: boolean;
  directReports: number;
};

/**
 * One manager's direct reports, a page at a time — or, with `managerId` null, the people at
 * the top: approved employees who report to nobody. Each says how many report to them, so
 * a screen can open the next level.
 */
export async function directReports(
  managerId: number | null,
  paging: { page: number; pageSize: number; q?: string },
): Promise<Page<ReportEntry>> {
  const conditions = ["u.approval_status = 'approved'", 'u.deleted_at IS NULL'];
  const params: SqlParam[] = [];
  if (managerId === null) conditions.push('u.manager_id IS NULL');
  else {
    conditions.push('u.manager_id = ?');
    params.push(managerId);
  }
  if (paging.q) {
    conditions.push('(u.name LIKE ? OR u.employee_code LIKE ?)');
    const term = `%${paging.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    params.push(term, term);
  }
  const where = `WHERE ${conditions.join(' AND ')}`;
  const count = await queryOne<RowDataPacket & { total: number }>(`SELECT COUNT(*) AS total FROM hr_users u ${where}`, params);
  // LIMIT/OFFSET interpolated: Zod-validated positive integers, pageSize capped at 100.
  const rows = await query<
    RowDataPacket & {
      id: number;
      name: string;
      employee_code: string;
      department_name: string | null;
      designation_name: string | null;
      is_active: number;
      direct_reports: number;
    }
  >(
    `SELECT u.id, u.name, u.employee_code, u.is_active, d.name AS department_name, g.name AS designation_name,
            (SELECT COUNT(*) FROM hr_users r
              WHERE r.manager_id = u.id AND r.deleted_at IS NULL AND r.approval_status = 'approved') AS direct_reports
       FROM hr_users u
       LEFT JOIN hr_departments d  ON d.id = u.department_id
       LEFT JOIN hr_designations g ON g.id = u.designation_id
       ${where}
      ORDER BY u.name ASC, u.id ASC
      LIMIT ${Number(paging.pageSize)} OFFSET ${Number((paging.page - 1) * paging.pageSize)}`,
    params,
  );
  return {
    items: rows.map((row) => ({
      userId: row.id,
      name: row.name,
      employeeCode: row.employee_code,
      departmentName: row.department_name,
      designationName: row.designation_name,
      isActive: Number(row.is_active) === 1,
      directReports: Number(row.direct_reports ?? 0),
    })),
    total: Number(count?.total ?? 0),
    page: paging.page,
    pageSize: paging.pageSize,
  };
}

/* -------------------------------------------------------------------------- */
/* Stand-in approvers                                                          */
/* -------------------------------------------------------------------------- */

/** Longest a stand-in may be named for at once. */
export const MAX_DELEGATION_DAYS = 120;

export type Delegation = {
  id: number;
  delegatorAccountId: number;
  delegatorName: string;
  delegateAccountId: number;
  delegateName: string;
  startsOn: string;
  endsOn: string;
  reason: string | null;
  status: 'upcoming' | 'active' | 'ended' | 'revoked';
  createdByName: string | null;
  revokedAt: string | null;
  revokedByName: string | null;
  createdAt: string;
};

interface DelegationRow extends RowDataPacket {
  id: number;
  delegator_account_id: number;
  delegator_name: string;
  delegate_account_id: number;
  delegate_name: string;
  starts_on: string;
  ends_on: string;
  reason: string | null;
  created_by_name: string | null;
  revoked_at: Date | string | null;
  revoked_by_name: string | null;
  created_at: Date | string;
}

const DELEGATION_SELECT = `
  SELECT g.id, g.delegator_account_id, a1.name AS delegator_name, g.delegate_account_id, a2.name AS delegate_name,
         DATE_FORMAT(g.starts_on, '%Y-%m-%d') AS starts_on, DATE_FORMAT(g.ends_on, '%Y-%m-%d') AS ends_on,
         g.reason, g.created_by_name, g.revoked_at, g.revoked_by_name, g.created_at
    FROM approver_delegations g
    JOIN accounts a1 ON a1.id = g.delegator_account_id
    JOIN accounts a2 ON a2.id = g.delegate_account_id
`;

function toDelegation(row: DelegationRow): Delegation {
  const today = companyToday();
  const status: Delegation['status'] =
    row.revoked_at !== null ? 'revoked' : row.ends_on < today ? 'ended' : row.starts_on > today ? 'upcoming' : 'active';
  return {
    id: row.id,
    delegatorAccountId: Number(row.delegator_account_id),
    delegatorName: row.delegator_name,
    delegateAccountId: Number(row.delegate_account_id),
    delegateName: row.delegate_name,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    reason: row.reason,
    status,
    createdByName: row.created_by_name,
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    revokedByName: row.revoked_by_name,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function findDelegation(id: number): Promise<Delegation | null> {
  const row = await queryOne<DelegationRow>(`${DELEGATION_SELECT} WHERE g.id = ?`, [id]);
  return row ? toDelegation(row) : null;
}

export type DelegationFilters = {
  /** Either side: given by, or given to, this account. */
  accountId?: number;
  status?: 'current' | 'all';
};

/** A page of stand-ins, current and upcoming first. */
export async function listDelegations(
  filters: DelegationFilters,
  paging: { page: number; pageSize: number },
): Promise<Page<Delegation>> {
  const conditions: string[] = [];
  const params: SqlParam[] = [];
  if (filters.accountId) {
    conditions.push('(g.delegator_account_id = ? OR g.delegate_account_id = ?)');
    params.push(filters.accountId, filters.accountId);
  }
  if (filters.status === 'current') {
    conditions.push('g.revoked_at IS NULL AND g.ends_on >= ?');
    params.push(companyToday());
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const count = await queryOne<RowDataPacket & { total: number }>(
    `SELECT COUNT(*) AS total FROM approver_delegations g ${where}`,
    params,
  );
  const rows = await query<DelegationRow>(
    `${DELEGATION_SELECT} ${where}
      ORDER BY (g.revoked_at IS NULL AND g.ends_on >= ?) DESC, g.starts_on DESC, g.id DESC
      LIMIT ${Number(paging.pageSize)} OFFSET ${Number((paging.page - 1) * paging.pageSize)}`,
    [...params, companyToday()],
  );
  return { items: rows.map(toDelegation), total: Number(count?.total ?? 0), page: paging.page, pageSize: paging.pageSize };
}

/** An account that can be named as an approver or a stand-in: switched on. */
async function activeAccount(accountId: number): Promise<{ id: number; name: string } | null> {
  const row = await queryOne<RowDataPacket & { id: number; name: string; status: string }>(
    'SELECT id, name, status FROM accounts WHERE id = ? LIMIT 1',
    [accountId],
  );
  return row && row.status === 'active' ? { id: row.id, name: row.name } : null;
}

export type DelegationInput = {
  delegatorAccountId: number;
  delegateAccountId: number;
  startsOn: string;
  endsOn: string;
  reason: string | null;
};

/**
 * Names a stand-in. Refused: for oneself, starting in the past, ending before it starts,
 * longer than MAX_DELEGATION_DAYS, to a switched-off account, or overlapping another
 * current stand-in the same person gave (one stand-in at a time keeps "who can act" clear).
 */
export async function createDelegation(
  input: DelegationInput,
  creator: { accountId: number | null; name: string },
): Promise<Delegation> {
  if (input.delegatorAccountId === input.delegateAccountId) {
    throw badRequest('Someone cannot stand in for themselves.', { delegateAccountId: 'Choose someone else.' });
  }
  const today = companyToday();
  if (input.startsOn < today) {
    throw badRequest('A stand-in starts today or later.', { startsOn: 'Choose today or a later date.' });
  }
  if (input.endsOn < input.startsOn) {
    throw badRequest('The last day cannot be before the first.', { endsOn: 'Choose a date on or after the first day.' });
  }
  if (daysBetween(input.startsOn, input.endsOn) + 1 > MAX_DELEGATION_DAYS) {
    throw badRequest(`A stand-in can be named for at most ${MAX_DELEGATION_DAYS} days at a time.`, {
      endsOn: `At most ${MAX_DELEGATION_DAYS} days.`,
    });
  }
  const delegator = await activeAccount(input.delegatorAccountId);
  if (!delegator) throw notFound('The person whose approvals are handed over was not found.');
  const delegate = await activeAccount(input.delegateAccountId);
  if (!delegate) throw badRequest('That stand-in’s account is switched off or does not exist.', { delegateAccountId: 'Choose someone else.' });

  const overlap = await queryOne<RowDataPacket & { id: number }>(
    `SELECT id FROM approver_delegations
      WHERE delegator_account_id = ? AND revoked_at IS NULL AND starts_on <= ? AND ends_on >= ? LIMIT 1`,
    [input.delegatorAccountId, input.endsOn, input.startsOn],
  );
  if (overlap) {
    throw conflict(`${delegator.name} already has a stand-in for some of those days. End that one first.`, 'delegation_overlap');
  }

  const result = await execute(
    `INSERT INTO approver_delegations
       (delegator_account_id, delegate_account_id, starts_on, ends_on, reason, created_by_account_id, created_by_name)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      input.delegatorAccountId,
      input.delegateAccountId,
      input.startsOn,
      input.endsOn,
      input.reason,
      creator.accountId,
      creator.name.slice(0, 120),
    ],
  );
  return (await findDelegation(result.insertId))!;
}

/** Ends a stand-in now (or cancels an upcoming one). Idempotent refusal once revoked. */
export async function revokeDelegation(id: number, by: { name: string }): Promise<Delegation> {
  const current = await findDelegation(id);
  if (!current) throw notFound('Stand-in not found.');
  if (current.status === 'revoked') throw badRequest('That stand-in has already been ended.');
  if (current.status === 'ended') throw badRequest('That stand-in has already run its course.');
  await execute('UPDATE approver_delegations SET revoked_at = NOW(), revoked_by_name = ? WHERE id = ? AND revoked_at IS NULL', [
    by.name.slice(0, 120),
    id,
  ]);
  return (await findDelegation(id))!;
}

/** The accounts that have handed their approvals to `accountId` today. */
export async function delegatorsFor(accountId: number, on: string = companyToday()): Promise<number[]> {
  const rows = await query<RowDataPacket & { delegator_account_id: number }>(
    `SELECT DISTINCT delegator_account_id FROM approver_delegations
      WHERE delegate_account_id = ? AND revoked_at IS NULL AND starts_on <= ? AND ends_on >= ?`,
    [accountId, on, on],
  );
  return rows.map((row) => Number(row.delegator_account_id));
}

/** Who is standing in for `accountId` today, if anyone. */
export async function standInFor(accountId: number, on: string = companyToday()): Promise<{ accountId: number; name: string } | null> {
  const row = await queryOne<RowDataPacket & { delegate_account_id: number; name: string }>(
    `SELECT g.delegate_account_id, a.name FROM approver_delegations g JOIN accounts a ON a.id = g.delegate_account_id
      WHERE g.delegator_account_id = ? AND g.revoked_at IS NULL AND g.starts_on <= ? AND g.ends_on >= ?
      ORDER BY g.id DESC LIMIT 1`,
    [accountId, on, on],
  );
  return row ? { accountId: Number(row.delegate_account_id), name: row.name } : null;
}

/* -------------------------------------------------------------------------- */
/* Choosing people                                                             */
/* -------------------------------------------------------------------------- */

export type AccountChoice = { accountId: number; name: string; email: string; employeeCode: string | null };

/**
 * Switched-on accounts by name, email or employee code, a page at a time — for naming an
 * approver, a group member or a stand-in. HR staff without an HR profile are included.
 */
export async function searchAccounts(
  q: string | undefined,
  paging: { page: number; pageSize: number },
  /** Leave this account out — the person choosing, who cannot stand in for themselves. */
  excludeAccountId: number | null = null,
): Promise<Page<AccountChoice>> {
  const conditions = ["a.status = 'active'"];
  const params: SqlParam[] = [];
  if (excludeAccountId !== null) {
    conditions.push('a.id <> ?');
    params.push(excludeAccountId);
  }
  if (q) {
    const term = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    conditions.push('(a.name LIKE ? OR a.email LIKE ? OR h.employee_code LIKE ?)');
    params.push(term, term, term);
  }
  const where = `WHERE ${conditions.join(' AND ')}`;
  const from = `FROM accounts a LEFT JOIN hr_users h ON h.account_id = a.id AND h.deleted_at IS NULL`;
  const count = await queryOne<RowDataPacket & { total: number }>(`SELECT COUNT(*) AS total ${from} ${where}`, params);
  const rows = await query<RowDataPacket & { id: number; name: string; email: string; employee_code: string | null }>(
    `SELECT a.id, a.name, a.email, h.employee_code ${from} ${where}
      ORDER BY a.name ASC, a.id ASC
      LIMIT ${Number(paging.pageSize)} OFFSET ${Number((paging.page - 1) * paging.pageSize)}`,
    params,
  );
  return {
    items: rows.map((row) => ({ accountId: row.id, name: row.name, email: row.email, employeeCode: row.employee_code })),
    total: Number(count?.total ?? 0),
    page: paging.page,
    pageSize: paging.pageSize,
  };
}
