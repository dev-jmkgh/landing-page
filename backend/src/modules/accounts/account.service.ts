import bcrypt from 'bcryptjs';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { config } from '../../config/env';
import { execute, query, queryOne, withTransaction, type SqlParam } from '../../db/pool';
import { describeError, logger } from '../../utils/logger';

/**
 * One account per person (migrations 040–041, docs/unified-platform.md).
 *
 * `accounts` holds the email and the password. The website's `admin_users`, the
 * telecaller app's `telecaller_users` and the HR app's `hr_users` are application
 * PROFILES linked to it by `account_id`: they keep their ids, codes and history, and
 * decide whether that person may use that application (approval, active, deleted).
 *
 * Two invariants this module keeps, and the reason every password write must come
 * through it:
 *
 *   1. A linked profile's `password_hash` always equals its account's. Older code and
 *      the e2e suite read the profile column; copying the hash keeps them right.
 *   2. Each email has at most one account. A profile row that appears without one —
 *      a seed, a fixture, a row written before 041 — is adopted the first time the
 *      email is used, by the same rule 041 applied: the most recently used password
 *      wins.
 *
 * Token audiences are untouched: an HR token still only works on HR routes and a
 * telecaller token on telecalling ones. One account opens several applications; it
 * does not make their tokens interchangeable.
 */

export type Db = PoolConnection | null | undefined;

const BCRYPT_COST = 12;

/** A wrong email must cost the same as a wrong password. Same constant as the sign-ins. */
const DUMMY_HASH = '$2a$12$C6UzMDM.H6dfI/f/IKcEe.9F7d1Y2vgPQ5DR/gPCk6iiCV8AqOb1S';

export const PROFILE_TABLES = ['admin_users', 'telecaller_users', 'hr_users'] as const;
export type ProfileTable = (typeof PROFILE_TABLES)[number];

export interface AccountRow extends RowDataPacket {
  id: number;
  email: string;
  name: string;
  password_hash: string;
  status: 'active' | 'disabled';
  email_verified_at: Date | null;
  password_changed_at: Date;
  last_login_at: Date | null;
}

const ACCOUNT_COLUMNS =
  'id, email, name, password_hash, status, email_verified_at, password_changed_at, last_login_at';

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * The root administrator configured in the environment (ADMIN_EMAIL with its hash). Never
 * locked out by an access decision, and holds every permission: there would otherwise be
 * nobody left to undo a mistake.
 */
export function isRootAdminEmail(email: string): boolean {
  return Boolean(config.admin.email && config.admin.passwordHash) && normaliseEmail(email) === config.admin.email;
}

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_COST);
}

async function select<T extends RowDataPacket>(db: Db, sql: string, params: SqlParam[] = []): Promise<T[]> {
  if (db) {
    const [rows] = await db.execute<T[]>(sql, params);
    return rows;
  }
  return query<T>(sql, params);
}

async function run(db: Db, sql: string, params: SqlParam[] = []): Promise<ResultSetHeader> {
  if (db) {
    const [result] = await db.execute<ResultSetHeader>(sql, params);
    return result;
  }
  return execute(sql, params);
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ER_DUP_ENTRY';
}

function isDeadlock(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
  return code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT';
}

/* -------------------------------------------------------------------------- */
/* Reading                                                                     */
/* -------------------------------------------------------------------------- */

export async function findAccountByEmail(db: Db, email: string, lock = false): Promise<AccountRow | null> {
  const rows = await select<AccountRow>(
    db,
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE email = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [normaliseEmail(email)],
  );
  return rows[0] ?? null;
}

export async function findAccountById(db: Db, id: number, lock = false): Promise<AccountRow | null> {
  const rows = await select<AccountRow>(
    db,
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [id],
  );
  return rows[0] ?? null;
}

/* -------------------------------------------------------------------------- */
/* Adopting profiles that have no account yet                                 */
/* -------------------------------------------------------------------------- */

type Candidate = {
  table: ProfileTable;
  id: number;
  name: string;
  passwordHash: string;
  emailVerifiedAt: Date | null;
  createdAt: Date;
  lastLoginAt: Date | null;
};

interface CandidateRow extends RowDataPacket {
  id: number;
  name: string | null;
  password_hash: string;
  email_verified_at: Date | null;
  created_at: Date;
  last_login_at: Date | null;
}

/**
 * Whether `a`'s password outranks `b`'s: the one signed in to more recently wins, and a
 * profile never signed in to loses to any that was; between two never used, the newer.
 * The rule migration 041 applies, as the user decided it (2026-11-23).
 */
function outranks(a: Candidate, b: Candidate): boolean {
  if (a.lastLoginAt && b.lastLoginAt) return a.lastLoginAt >= b.lastLoginAt;
  if (a.lastLoginAt || b.lastLoginAt) return a.lastLoginAt !== null;
  return a.createdAt >= b.createdAt;
}

/**
 * Profiles with this email and no account, locked for the adoption.
 *
 * LOCKS ONLY ROWS THAT EXIST. A locking read that finds nothing takes a gap lock in
 * InnoDB, and two transactions holding the same gap that then both insert into it
 * deadlock — which is what two administrators adding two new people at the same moment
 * did. So the email is probed with a plain read, and only the profiles found are locked,
 * by primary key. A race on a brand-new email is settled by the unique indexes instead.
 */
async function unlinkedProfiles(connection: PoolConnection, email: string): Promise<Candidate[]> {
  const found: Candidate[] = [];
  for (const table of PROFILE_TABLES) {
    const probe = await select<RowDataPacket & { id: number }>(
      connection,
      `SELECT id FROM ${table} WHERE email = ? AND account_id IS NULL`,
      [email],
    );
    if (probe.length === 0) continue;

    // admin_users has no email_verified_at: an administrator's address is vouched for.
    const verified = table === 'admin_users' ? 'created_at' : 'email_verified_at';
    const rows = await select<CandidateRow>(
      connection,
      `SELECT id, name, password_hash, ${verified} AS email_verified_at, created_at, last_login_at
         FROM ${table}
        WHERE id IN (${probe.map(() => '?').join(', ')}) AND account_id IS NULL
        FOR UPDATE`,
      probe.map((row) => row.id),
    );
    for (const row of rows) {
      found.push({
        table,
        id: row.id,
        name: row.name?.trim() || email.split('@')[0] || email,
        passwordHash: row.password_hash,
        emailVerifiedAt: row.email_verified_at,
        createdAt: new Date(row.created_at),
        lastLoginAt: row.last_login_at ? new Date(row.last_login_at) : null,
      });
    }
  }
  return found;
}

const earliest = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a < b ? a : b);
const latest = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a > b ? a : b);

async function linkedProfileCount(connection: PoolConnection, accountId: number): Promise<number> {
  const rows = await select<RowDataPacket & { n: number }>(
    connection,
    `SELECT (SELECT COUNT(*) FROM admin_users WHERE account_id = ?)
          + (SELECT COUNT(*) FROM telecaller_users WHERE account_id = ?)
          + (SELECT COUNT(*) FROM hr_users WHERE account_id = ?) AS n`,
    [accountId, accountId, accountId],
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Links every unlinked profile with this email to its account, creating the account
 * when there is none, and every linked profile is then given the account's hash.
 *
 * Whose password: with no account, the candidate signed in to most recently (see
 * `outranks`). With an account, the account's own password stays — it is the one in use
 * — unless a candidate was signed in to after anything that happened to the account, or
 * the account has no profile left at all (a demo seed wiped and rewrote its tables): then
 * the candidate's wins, as it would have in the merge.
 */
async function adoptUnlinked(connection: PoolConnection, email: string): Promise<AccountRow | null> {
  // An account that exists is locked by id (a record lock); one that does not is not
  // locked at all — see `unlinkedProfiles` for why.
  const seen = await findAccountByEmail(connection, email);
  const account = seen ? await findAccountById(connection, seen.id, true) : null;
  const candidates = await unlinkedProfiles(connection, email);
  if (candidates.length === 0) return account;

  const winner = candidates.reduce((best, next) => (outranks(next, best) ? next : best));
  const verifiedAt = candidates.reduce<Date | null>((at, next) => earliest(at, next.emailVerifiedAt), null);
  const lastLoginAt = candidates.reduce<Date | null>((at, next) => latest(at, next.lastLoginAt), null);
  const winnerSetAt = winner.lastLoginAt ?? winner.createdAt;

  let accountId: number;
  let passwordHash: string;

  if (!account) {
    const created = await run(
      connection,
      `INSERT INTO accounts
         (email, name, password_hash, email_verified_at, status, password_changed_at, last_login_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      [email, winner.name.slice(0, 120), winner.passwordHash, verifiedAt, winnerSetAt, lastLoginAt],
    );
    accountId = created.insertId;
    passwordHash = winner.passwordHash;
  } else {
    accountId = account.id;
    const orphaned = (await linkedProfileCount(connection, account.id)) === 0;
    const accountLastTouched = latest(account.last_login_at, new Date(account.password_changed_at));
    const winnerIsNewer =
      orphaned || (winner.lastLoginAt !== null && accountLastTouched !== null && winner.lastLoginAt > accountLastTouched);
    passwordHash = winnerIsNewer ? winner.passwordHash : account.password_hash;
    await run(
      connection,
      `UPDATE accounts
          SET name = ?, password_hash = ?, password_changed_at = ?,
              email_verified_at = ?, last_login_at = ?
        WHERE id = ?`,
      [
        winnerIsNewer ? winner.name.slice(0, 120) : account.name,
        passwordHash,
        winnerIsNewer ? winnerSetAt : account.password_changed_at,
        earliest(account.email_verified_at, verifiedAt),
        latest(account.last_login_at, lastLoginAt),
        accountId,
      ],
    );
  }

  for (const candidate of candidates) {
    await run(connection, `UPDATE ${candidate.table} SET account_id = ? WHERE id = ? AND account_id IS NULL`, [
      accountId,
      candidate.id,
    ]);
  }
  await copyHashToProfiles(connection, accountId, passwordHash);

  logger.info('Profiles linked to an account', {
    accountId,
    profiles: candidates.map((candidate) => `${candidate.table}:${candidate.id}`),
    created: !account,
  });
  return findAccountById(connection, accountId);
}

async function hasUnlinkedProfiles(email: string): Promise<boolean> {
  const rows = await query<RowDataPacket>(
    `SELECT 1 FROM hr_users WHERE email = ? AND account_id IS NULL
     UNION ALL
     SELECT 1 FROM telecaller_users WHERE email = ? AND account_id IS NULL
     UNION ALL
     SELECT 1 FROM admin_users WHERE email = ? AND account_id IS NULL
     LIMIT 1`,
    [email, email, email],
  );
  return rows.length > 0;
}

/**
 * The account for this email, adopting any profile that has none yet. Null when
 * nobody holds the email in any application.
 *
 * The fast path is one indexed read; the transaction runs only when an unlinked
 * profile exists, which after migration 041 is a row written by a seed or a fixture.
 */
export async function resolveAccount(emailInput: string): Promise<AccountRow | null> {
  const email = normaliseEmail(emailInput);
  if (!(await hasUnlinkedProfiles(email))) return findAccountByEmail(null, email);

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await withTransaction((connection) => adoptUnlinked(connection, email));
    } catch (error) {
      // Two sign-ins adopting the same email at once: the loser re-reads the winner's work.
      if (attempt < 2 && (isDuplicateKey(error) || isDeadlock(error))) continue;
      throw error;
    }
  }
}

/**
 * The account if this is its password, otherwise null. A wrong email costs the same
 * bcrypt comparison as a wrong password, so the timing says nothing either.
 */
export async function verifyAccountPassword(emailInput: string, password: string): Promise<AccountRow | null> {
  const account = await resolveAccount(emailInput);
  const matches = await bcrypt.compare(password, account?.password_hash ?? DUMMY_HASH).catch(() => false);
  return account && matches ? account : null;
}

/** The account a profile belongs to, linking it first if it has none. */
export async function accountForProfile(table: ProfileTable, profileId: number): Promise<AccountRow | null> {
  const row = await queryOne<RowDataPacket & { account_id: number | null; email: string }>(
    `SELECT account_id, email FROM ${table} WHERE id = ? LIMIT 1`,
    [profileId],
  );
  if (!row) return null;
  if (row.account_id) return findAccountById(null, row.account_id);
  return resolveAccount(row.email);
}

export async function recordAccountSignIn(accountId: number): Promise<void> {
  await execute('UPDATE accounts SET last_login_at = NOW() WHERE id = ?', [accountId]).catch((error) =>
    logger.warn('Could not record the account sign-in', describeError(error)),
  );
}

/* -------------------------------------------------------------------------- */
/* Writing                                                                     */
/* -------------------------------------------------------------------------- */

async function copyHashToProfiles(db: Db, accountId: number, passwordHash: string): Promise<void> {
  for (const table of PROFILE_TABLES) {
    await run(db, `UPDATE ${table} SET password_hash = ? WHERE account_id = ? AND password_hash <> ?`, [
      passwordHash,
      accountId,
      passwordHash,
    ]);
  }
}

/**
 * Sets the account's password — for every application it opens — and copies the hash
 * onto each linked profile. Bumps `session_version` for phase 2's session checks.
 * Callers end the account's sessions with `revokeAccountSessions`.
 */
export async function setAccountPassword(db: Db, accountId: number, passwordHash: string): Promise<void> {
  await run(
    db,
    `UPDATE accounts
        SET password_hash = ?, password_changed_at = NOW(), session_version = session_version + 1
      WHERE id = ?`,
    [passwordHash, accountId],
  );
  await copyHashToProfiles(db, accountId, passwordHash);
}

/**
 * Signs the account out of every phone, in every app: the telecaller app's and the HR
 * app's refresh sessions. A password belongs to the person now, so a changed or reset
 * password ends them all. Access tokens already issued run out within minutes.
 */
export async function revokeAccountSessions(db: Db, accountId: number): Promise<number> {
  const telecalling = await run(
    db,
    `UPDATE mobile_sessions s
       JOIN telecaller_users u ON u.id = s.user_id
        SET s.revoked_at = NOW(), s.push_token = NULL
      WHERE u.account_id = ? AND s.revoked_at IS NULL`,
    [accountId],
  );
  const hr = await run(
    db,
    `UPDATE hr_sessions s
       JOIN hr_users u ON u.id = s.user_id
        SET s.revoked_at = NOW(), s.push_token = NULL
      WHERE u.account_id = ? AND s.revoked_at IS NULL`,
    [accountId],
  );
  return telecalling.affectedRows + hr.affectedRows;
}

/**
 * Whether an email is held by an account other than `exceptAccountId`, or by a
 * profile not linked to that account.
 */
export async function emailHeldElsewhere(db: Db, emailInput: string, exceptAccountId: number | null): Promise<boolean> {
  const email = normaliseEmail(emailInput);
  const except = exceptAccountId ?? 0;
  const rows = await select<RowDataPacket>(
    db,
    `SELECT 1 FROM accounts WHERE email = ? AND id <> ?
     UNION ALL
     SELECT 1 FROM hr_users WHERE email = ? AND (account_id IS NULL OR account_id <> ?)
     UNION ALL
     SELECT 1 FROM telecaller_users WHERE email = ? AND (account_id IS NULL OR account_id <> ?)
     UNION ALL
     SELECT 1 FROM admin_users WHERE email = ? AND (account_id IS NULL OR account_id <> ?)
     LIMIT 1`,
    [email, except, email, except, email, except, email, except],
  );
  return rows.length > 0;
}

/**
 * Moves the account, and every profile linked to it, to a new email. The caller has
 * checked `emailHeldElsewhere`; the unique indexes stay the authority under a race.
 */
export async function changeAccountEmail(db: Db, accountId: number, emailInput: string): Promise<void> {
  const email = normaliseEmail(emailInput);
  await run(db, 'UPDATE accounts SET email = ? WHERE id = ?', [email, accountId]);
  for (const table of PROFILE_TABLES) {
    await run(db, `UPDATE ${table} SET email = ? WHERE account_id = ?`, [email, accountId]);
  }
}

/* -------------------------------------------------------------------------- */
/* Claiming an account for a new profile                                       */
/* -------------------------------------------------------------------------- */

export type SignupClaim =
  | { ok: true; accountId: number; passwordHash: string; created: boolean }
  | { ok: false; reason: 'password_mismatch' };

/**
 * The account a self-registration joins, inside the registration's transaction.
 *
 * New email: a new account with the password typed. Known email (the person already
 * uses another JMK app): they join THAT account, which needs the password they
 * already have — typing a new one would otherwise change their password in the other
 * app, or let anyone who knows their email attach a profile to their account.
 */
export async function claimAccountForSignup(
  connection: PoolConnection,
  input: { email: string; name: string; password: string },
): Promise<SignupClaim> {
  const email = normaliseEmail(input.email);
  const account = await adoptUnlinked(connection, email);

  if (!account) {
    const passwordHash = await hashPassword(input.password);
    const created = await run(
      connection,
      `INSERT INTO accounts (email, name, password_hash, status, password_changed_at)
       VALUES (?, ?, ?, 'active', NOW())`,
      [email, input.name.trim().slice(0, 120), passwordHash],
    );
    return { ok: true, accountId: created.insertId, passwordHash, created: true };
  }

  const matches = await bcrypt.compare(input.password, account.password_hash).catch(() => false);
  if (!matches) return { ok: false, reason: 'password_mismatch' };
  return { ok: true, accountId: account.id, passwordHash: account.password_hash, created: false };
}

export type AdminClaim = { accountId: number; existing: boolean; sessionsRevoked: number };

/**
 * The account a profile an administrator creates joins, inside the creation's
 * transaction.
 *
 * The administrator chose a password and will hand it over. When the person already
 * has an account it becomes that account's password — in every app — and their other
 * sessions end, exactly as a reset would. Ignoring it instead would have the
 * administrator hand over a password that does not work. `existing` lets the screen
 * say so.
 */
export async function claimAccountForAdmin(
  connection: PoolConnection,
  input: { email: string; name: string; passwordHash: string },
): Promise<AdminClaim> {
  const email = normaliseEmail(input.email);
  const account = await adoptUnlinked(connection, email);

  if (!account) {
    const created = await run(
      connection,
      `INSERT INTO accounts (email, name, password_hash, email_verified_at, status, password_changed_at)
       VALUES (?, ?, ?, NOW(), 'active', NOW())`,
      [email, input.name.trim().slice(0, 120), input.passwordHash],
    );
    return { accountId: created.insertId, existing: false, sessionsRevoked: 0 };
  }

  await setAccountPassword(connection, account.id, input.passwordHash);
  const sessionsRevoked = await revokeAccountSessions(connection, account.id);
  return { accountId: account.id, existing: true, sessionsRevoked };
}
