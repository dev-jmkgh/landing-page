import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { query, queryOne, withTransaction, type SqlParam } from '../../db/pool';
import { conflict, notFound } from '../../utils/httpError';
import { logger } from '../../utils/logger';
import { isRootAdminEmail, normaliseEmail, revokeAccountSessions } from './account.service';
import { holds, permissionsFor } from './rbac.service';
import { WEBSITE_ENTRY } from './rbac.catalogue';

/**
 * Application access (migration 042): which JMK applications an account may open,
 * checked on every protected request — so switching an app off locks the person out
 * at once, old browser tab and signed-in phone included.
 *
 * Access is independent of role. With no explicit row it follows the account's profiles
 * (see `defaultAccess`), which is who could use each application before access existed.
 * An administrator's row — on or off — wins over that default.
 *
 * The account in ADMIN_EMAIL (the configured root administrator) is never locked out by
 * an access row: there would be nobody left to switch it back on.
 */

export const APP_CODES = ['hrm', 'telecalling', 'enquiries'] as const;
export type AppCode = (typeof APP_CODES)[number];

/** Telecalling roles that run the HR pages of the website today. */
const HR_WEB_ROLES = new Set(['admin', 'manager', 'supervisor']);

interface GateRow extends RowDataPacket {
  account_id: number;
  email: string;
  status: 'active' | 'disabled';
  session_version: number;
  app_active: number | null;
  explicit: number | null;
  tc_role: string | null;
  has_hr: number;
  has_admin: number;
}

const GATE_SELECT = `
  SELECT a.id AS account_id, a.email, a.status, a.session_version,
         ap.is_active AS app_active, x.is_enabled AS explicit,
         (SELECT t.role FROM telecaller_users t WHERE t.account_id = a.id LIMIT 1) AS tc_role,
         EXISTS (SELECT 1 FROM hr_users h WHERE h.account_id = a.id) AS has_hr,
         EXISTS (SELECT 1 FROM admin_users w WHERE w.account_id = a.id) AS has_admin
    FROM accounts a
    LEFT JOIN applications ap ON ap.code = ?
    LEFT JOIN account_app_access x ON x.account_id = a.id AND x.application_id = ap.id`;

export { isRootAdminEmail };

function defaultAccess(app: AppCode, row: Pick<GateRow, 'tc_role' | 'has_hr' | 'has_admin'>): boolean {
  switch (app) {
    case 'telecalling':
      return row.tc_role !== null;
    case 'hrm':
      return Number(row.has_hr) === 1 || (row.tc_role !== null && HR_WEB_ROLES.has(row.tc_role));
    case 'enquiries':
      return Number(row.has_admin) === 1;
  }
}

function effectiveAccess(app: AppCode, row: GateRow): boolean {
  if (row.app_active !== null && Number(row.app_active) !== 1) return false;
  if (isRootAdminEmail(row.email)) return true;
  if (row.explicit !== null) return Number(row.explicit) === 1;
  return defaultAccess(app, row);
}

export type GateFailure = 'disabled' | 'stale' | 'no_access';
export type GateResult = { ok: true; accountId: number | null } | { ok: false; reason: GateFailure };

/**
 * The one check every protected request makes: the account is switched on, the session
 * is not older than its last "sign out everywhere" (password change, reset, switch-off),
 * and — when `app` is given — it may open that application.
 *
 * `sessionVersion` is the `sv` a token or cookie was minted with; absent on tokens from
 * before migration 042, which simply run out.
 *
 * No account at all is a pass: only a profile no one has signed in to since migration 040
 * lacks one, and the sign-in that minted the credential would have linked it.
 */
function judge(row: GateRow | null, app: AppCode | null, sessionVersion: number | undefined): GateResult {
  if (!row) return { ok: true, accountId: null };
  if (row.status !== 'active' && !isRootAdminEmail(row.email)) return { ok: false, reason: 'disabled' };
  if (sessionVersion !== undefined && Number(row.session_version) !== sessionVersion) {
    return { ok: false, reason: 'stale' };
  }
  if (app && !effectiveAccess(app, row)) return { ok: false, reason: 'no_access' };
  return { ok: true, accountId: row.account_id };
}

export async function gateAccount(
  accountId: number,
  app: AppCode | null,
  sessionVersion?: number,
): Promise<GateResult> {
  const row = await queryOne<GateRow>(`${GATE_SELECT} WHERE a.id = ?`, [app ?? '', accountId]);
  return judge(row, app, sessionVersion);
}

export async function gateEmail(email: string, app: AppCode | null, sessionVersion?: number): Promise<GateResult> {
  const row = await queryOne<GateRow>(`${GATE_SELECT} WHERE a.email = ?`, [app ?? '', normaliseEmail(email)]);
  return judge(row, app, sessionVersion);
}

export async function gateProfile(
  table: 'hr_users' | 'telecaller_users',
  profileId: number,
  app: AppCode | null,
  sessionVersion?: number,
): Promise<GateResult> {
  const row = await queryOne<GateRow>(
    `${GATE_SELECT} WHERE a.id = (SELECT p.account_id FROM ${table} p WHERE p.id = ?)`,
    [app ?? '', profileId],
  );
  return judge(row, app, sessionVersion);
}

/** What a phone token carries about its account: its id and session version. */
export async function sessionClaims(
  table: 'hr_users' | 'telecaller_users',
  profileId: number,
): Promise<{ acc: number; sv: number } | null> {
  const row = await queryOne<RowDataPacket & { id: number; session_version: number }>(
    `SELECT a.id, a.session_version FROM accounts a JOIN ${table} p ON p.account_id = a.id WHERE p.id = ? LIMIT 1`,
    [profileId],
  );
  return row ? { acc: row.id, sv: Number(row.session_version) } : null;
}

/** The refusal each failure becomes, for routes and refresh endpoints. */
export const GATE_MESSAGES: Record<GateFailure, { code: string; message: string }> = {
  disabled: {
    code: 'account_disabled',
    message: 'Your JMK account has been switched off. Please speak to your administrator.',
  },
  stale: { code: 'session_ended', message: 'Your session has ended. Please sign in again.' },
  no_access: {
    code: 'app_access_revoked',
    message: 'Your access to this app has been switched off. Please speak to your administrator.',
  },
};

/* -------------------------------------------------------------------------- */
/* The app switcher                                                            */
/* -------------------------------------------------------------------------- */

export type LauncherApp = { code: AppCode; name: string; description: string | null; path: string; icon: string | null };

interface ApplicationRow extends RowDataPacket {
  id: number;
  code: AppCode;
  name: string;
  description: string | null;
  web_path: string | null;
  icon: string | null;
  is_active: number;
}

async function activeApplications(): Promise<ApplicationRow[]> {
  return query<ApplicationRow>(
    'SELECT id, code, name, description, web_path, icon, is_active FROM applications WHERE is_active = 1 ORDER BY sort_order, id',
  );
}

async function liveTelecallerProfile(email: string): Promise<boolean> {
  const telecaller = await queryOne<RowDataPacket & { is_active: number; approval_status: string }>(
    'SELECT is_active, approval_status FROM telecaller_users WHERE email = ? LIMIT 1',
    [normaliseEmail(email)],
  );
  return Boolean(telecaller && Number(telecaller.is_active) === 1 && telecaller.approval_status === 'approved');
}

async function liveHrProfile(email: string): Promise<boolean> {
  const accountId = await accountIdForEmail(email);
  const row = await queryOne<RowDataPacket & { id: number }>(
    `SELECT id FROM hr_users
      WHERE ${accountId !== null ? 'account_id = ?' : 'email = ?'}
        AND approval_status = 'approved' AND is_active = 1 AND deleted_at IS NULL LIMIT 1`,
    [accountId ?? normaliseEmail(email)],
  );
  return row !== null;
}

/**
 * The applications whose website pages this signed-in website user can open, for the app
 * switcher and the sidebar: access to the app, and a permission that opens one of its
 * pages (migration 043). The Telecalling and HR pages also act as the person's telecalling
 * profile (see `requireActor`), so they need a live one.
 */
export async function websiteApps(email: string): Promise<LauncherApp[]> {
  const apps = await activeApplications();
  const liveTelecaller = await liveTelecallerProfile(email);
  const accountId = await accountIdForEmail(email);

  const open: LauncherApp[] = [];
  for (const app of apps) {
    if (!app.web_path || !(APP_CODES as readonly string[]).includes(app.code)) continue;
    const gate = await gateEmail(email, app.code);
    if (!gate.ok) continue;
    // The Telecalling pages act as a telecalling profile; the HR office pages as one, or —
    // since phase 7 — as the person's HR profile (`requireOfficeActor`).
    if (app.code === 'telecalling' && !liveTelecaller) continue;
    if (app.code === 'hrm' && !liveTelecaller && !(await liveHrProfile(email))) continue;
    const permissions = await permissionsFor(accountId, app.code);
    if (!WEBSITE_ENTRY[app.code].some((code) => holds(permissions, code))) continue;
    open.push({ code: app.code, name: app.name, description: app.description, path: app.web_path, icon: app.icon });
  }
  return open;
}

/**
 * HR self-service on the website (phase 7): the HR profile behind this email — approved,
 * switched on, not deleted — when its account may open HR Management. What the website's
 * "My HR" pages act as, through the HR app's own endpoints. `isManager`: whether they decide
 * for a team, so the home page shows the team's day.
 */
export async function hrSelfService(
  email: string,
): Promise<{ userId: number; name: string; employeeCode: string; isManager: boolean } | null> {
  const accountId = await accountIdForEmail(email);
  const row = await queryOne<RowDataPacket & { id: number; name: string; employee_code: string }>(
    `SELECT id, name, employee_code FROM hr_users
      WHERE ${accountId !== null ? 'account_id = ?' : 'email = ?'}
        AND approval_status = 'approved' AND is_active = 1 AND deleted_at IS NULL
      LIMIT 1`,
    [accountId ?? email],
  );
  if (!row) return null;
  if (!(await gateEmail(email, 'hrm')).ok) return null;
  const permissions = await permissionsFor(accountId, 'hrm');
  return { userId: row.id, name: row.name, employeeCode: row.employee_code, isManager: holds(permissions, 'hrm.team.manage') };
}

/**
 * Whether this website user may open the Administration pages, and which: the same people
 * the routes admit — `requireActor` (a live telecalling profile whose account may open
 * Telecalling) and the platform permission.
 */
export async function administration(email: string): Promise<{ canManageAccess: boolean; canManageRoles: boolean }> {
  const none = { canManageAccess: false, canManageRoles: false };
  if (!(await liveTelecallerProfile(email))) return none;
  if (!(await gateEmail(email, 'telecalling')).ok) return none;
  const platform = await permissionsFor(await accountIdForEmail(email), 'platform');
  return {
    canManageAccess: holds(platform, 'platform.access.manage'),
    canManageRoles: holds(platform, 'platform.roles.manage'),
  };
}

/* -------------------------------------------------------------------------- */
/* Administration: listing accounts                                            */
/* -------------------------------------------------------------------------- */

export type AppAccess = { enabled: boolean; explicit: boolean; changedBy: string | null; changedAt: string | null };

export type AccountSummary = {
  id: number;
  email: string;
  name: string;
  status: 'active' | 'disabled';
  lastLoginAt: string | null;
  isRootAdmin: boolean;
  profiles: {
    website: { id: number; isActive: boolean } | null;
    telecalling: { id: number; employeeCode: string; role: string; isActive: boolean; approvalStatus: string } | null;
    hr: {
      id: number;
      employeeCode: string;
      role: string;
      isActive: boolean;
      approvalStatus: string;
      deleted: boolean;
    } | null;
  };
  access: Record<AppCode, AppAccess>;
};

interface AccountListRow extends RowDataPacket {
  id: number;
  email: string;
  name: string;
  status: 'active' | 'disabled';
  last_login_at: Date | null;
  web_id: number | null;
  web_active: number | null;
  tc_id: number | null;
  tc_code: string | null;
  tc_role: string | null;
  tc_active: number | null;
  tc_approval: string | null;
  hr_id: number | null;
  hr_code: string | null;
  hr_role: string | null;
  hr_active: number | null;
  hr_approval: string | null;
  hr_deleted: number | null;
}

interface AccessRow extends RowDataPacket {
  account_id: number;
  code: AppCode;
  is_enabled: number;
  changed_by_name: string | null;
  changed_at: Date;
}

const ACCOUNT_FROM = `
    FROM accounts a
    LEFT JOIN admin_users w ON w.account_id = a.id
    LEFT JOIN telecaller_users t ON t.account_id = a.id
    LEFT JOIN hr_users h ON h.account_id = a.id`;

const ACCOUNT_COLUMNS = `
  a.id, a.email, a.name, a.status, a.last_login_at,
  w.id AS web_id, w.is_active AS web_active,
  t.id AS tc_id, t.employee_code AS tc_code, t.role AS tc_role, t.is_active AS tc_active, t.approval_status AS tc_approval,
  h.id AS hr_id, h.employee_code AS hr_code, h.role AS hr_role, h.is_active AS hr_active,
  h.approval_status AS hr_approval, h.deleted_at IS NOT NULL AS hr_deleted`;

const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);

function toSummary(row: AccountListRow, explicit: AccessRow[]): AccountSummary {
  const access = {} as Record<AppCode, AppAccess>;
  const root = isRootAdminEmail(row.email);
  for (const app of APP_CODES) {
    const decision = explicit.find((entry) => entry.code === app);
    const defaults = defaultAccess(app, {
      tc_role: row.tc_role,
      has_hr: row.hr_id ? 1 : 0,
      has_admin: row.web_id ? 1 : 0,
    } as GateRow);
    access[app] = {
      enabled: root || (decision ? Number(decision.is_enabled) === 1 : defaults),
      explicit: Boolean(decision),
      changedBy: decision?.changed_by_name ?? null,
      changedAt: decision ? iso(decision.changed_at) : null,
    };
  }
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    status: row.status,
    lastLoginAt: iso(row.last_login_at),
    isRootAdmin: root,
    profiles: {
      website: row.web_id ? { id: row.web_id, isActive: Number(row.web_active) === 1 } : null,
      telecalling: row.tc_id
        ? {
            id: row.tc_id,
            employeeCode: row.tc_code ?? '',
            role: row.tc_role ?? '',
            isActive: Number(row.tc_active) === 1,
            approvalStatus: row.tc_approval ?? '',
          }
        : null,
      hr: row.hr_id
        ? {
            id: row.hr_id,
            employeeCode: row.hr_code ?? '',
            role: row.hr_role ?? '',
            isActive: Number(row.hr_active) === 1,
            approvalStatus: row.hr_approval ?? '',
            deleted: Number(row.hr_deleted) === 1,
          }
        : null,
    },
    access,
  };
}

async function explicitAccess(accountIds: number[]): Promise<AccessRow[]> {
  if (accountIds.length === 0) return [];
  return query<AccessRow>(
    `SELECT x.account_id, ap.code, x.is_enabled, x.changed_by_name, x.changed_at
       FROM account_app_access x JOIN applications ap ON ap.id = x.application_id
      WHERE x.account_id IN (${accountIds.map(() => '?').join(', ')})`,
    accountIds,
  );
}

const likeTerm = (q: string) => `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

export type AccountListFilters = { q?: string; status?: 'active' | 'disabled'; page: number; pageSize: number };

/** One page of accounts, alphabetical, searchable by name, email or employee code. */
export async function listAccounts(
  filters: AccountListFilters,
): Promise<{ items: AccountSummary[]; total: number; page: number; pageSize: number }> {
  const conditions: string[] = [];
  const params: SqlParam[] = [];
  if (filters.q) {
    const term = likeTerm(filters.q);
    conditions.push('(a.name LIKE ? OR a.email LIKE ? OR t.employee_code LIKE ? OR h.employee_code LIKE ?)');
    params.push(term, term, term, term);
  }
  if (filters.status) {
    conditions.push('a.status = ?');
    params.push(filters.status);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const totalRow = await queryOne<RowDataPacket & { total: number }>(
    `SELECT COUNT(*) AS total ${ACCOUNT_FROM} ${where}`,
    params,
  );
  // LIMIT and OFFSET are interpolated (validated integers): prepared statements refuse placeholders there.
  const offset = (filters.page - 1) * filters.pageSize;
  const rows = await query<AccountListRow>(
    `SELECT ${ACCOUNT_COLUMNS} ${ACCOUNT_FROM} ${where}
      ORDER BY a.name, a.id
      LIMIT ${filters.pageSize} OFFSET ${offset}`,
    params,
  );
  const decisions = await explicitAccess(rows.map((row) => row.id));
  return {
    items: rows.map((row) => toSummary(row, decisions.filter((entry) => entry.account_id === row.id))),
    total: Number(totalRow?.total ?? 0),
    page: filters.page,
    pageSize: filters.pageSize,
  };
}

export async function findAccountSummary(accountId: number): Promise<AccountSummary | null> {
  const row = await queryOne<AccountListRow>(`SELECT ${ACCOUNT_COLUMNS} ${ACCOUNT_FROM} WHERE a.id = ?`, [accountId]);
  if (!row) return null;
  return toSummary(row, await explicitAccess([row.id]));
}

/* -------------------------------------------------------------------------- */
/* Administration: decisions                                                   */
/* -------------------------------------------------------------------------- */

/** Refuses an administrator changing their own access or status: they could lock themselves out. */
function refuseSelf(accountId: number, actorAccountId: number | null): void {
  if (actorAccountId !== null && actorAccountId === accountId) {
    throw conflict('You cannot change your own access. Ask another administrator.', 'own_account');
  }
}

function refuseRoot(summary: AccountSummary): void {
  if (summary.isRootAdmin) {
    throw conflict('This is the main administrator account, so its access cannot be switched off.', 'root_admin');
  }
}

/** Ends one application's phone sessions for the account. The website has no session rows. */
async function revokeAppSessions(connection: PoolConnection, accountId: number, app: AppCode): Promise<number> {
  const table = app === 'telecalling' ? 'mobile_sessions' : app === 'hrm' ? 'hr_sessions' : null;
  const profiles = app === 'telecalling' ? 'telecaller_users' : 'hr_users';
  if (!table) return 0;
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE ${table} s JOIN ${profiles} u ON u.id = s.user_id
        SET s.revoked_at = NOW(), s.push_token = NULL
      WHERE u.account_id = ? AND s.revoked_at IS NULL`,
    [accountId],
  );
  return result.affectedRows;
}

/**
 * Switches one application on or off for an account. Off ends that app's phone sessions
 * at once; open website pages of it stop working on their next request, because every
 * request checks access.
 */
export async function setAppAccess(
  accountId: number,
  app: AppCode,
  enabled: boolean,
  by: { name: string | null; accountId: number | null },
): Promise<{ summary: AccountSummary; sessionsRevoked: number }> {
  const before = await findAccountSummary(accountId);
  if (!before) throw notFound('Account not found.');
  refuseSelf(accountId, by.accountId);
  if (!enabled) refuseRoot(before);

  const sessionsRevoked = await withTransaction(async (connection) => {
    const [apps] = await connection.execute<ApplicationRow[]>('SELECT id, code FROM applications WHERE code = ?', [app]);
    const application = apps[0];
    if (!application) throw notFound('Application not found.');
    await connection.execute(
      `INSERT INTO account_app_access (account_id, application_id, is_enabled, changed_by_name, changed_at)
       VALUES (?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE is_enabled = VALUES(is_enabled), changed_by_name = VALUES(changed_by_name),
                               changed_at = VALUES(changed_at)`,
      [accountId, application.id, enabled ? 1 : 0, by.name ? by.name.slice(0, 120) : null],
    );
    return enabled ? 0 : revokeAppSessions(connection, accountId, app);
  });

  logger.info('Application access changed', { accountId, app, enabled, sessionsRevoked });
  const summary = await findAccountSummary(accountId);
  return { summary: summary!, sessionsRevoked };
}

/**
 * Switches a whole account off (every application, every device) or back on. Off bumps the
 * session version, so website sessions end on their next request too.
 */
export async function setAccountStatus(
  accountId: number,
  active: boolean,
  by: { accountId: number | null },
): Promise<{ summary: AccountSummary; sessionsRevoked: number }> {
  const before = await findAccountSummary(accountId);
  if (!before) throw notFound('Account not found.');
  refuseSelf(accountId, by.accountId);
  if (!active) refuseRoot(before);

  const sessionsRevoked = await withTransaction(async (connection) => {
    await connection.execute(
      `UPDATE accounts
          SET status = ?, session_version = session_version + IF(? = 'disabled', 1, 0)
        WHERE id = ?`,
      [active ? 'active' : 'disabled', active ? 'active' : 'disabled', accountId],
    );
    return active ? 0 : revokeAccountSessions(connection, accountId);
  });

  logger.info('Account status changed', { accountId, active, sessionsRevoked });
  const summary = await findAccountSummary(accountId);
  return { summary: summary!, sessionsRevoked };
}

/** Ends every session of the account — phones and website — without changing anything else. */
export async function signOutEverywhere(accountId: number): Promise<number> {
  const exists = await findAccountSummary(accountId);
  if (!exists) throw notFound('Account not found.');
  return withTransaction(async (connection) => {
    await connection.execute('UPDATE accounts SET session_version = session_version + 1 WHERE id = ?', [accountId]);
    return revokeAccountSessions(connection, accountId);
  });
}

/** The account id behind a website or telecalling identity, for "not yourself" checks. */
export async function accountIdForEmail(email: string): Promise<number | null> {
  const row = await queryOne<RowDataPacket & { id: number }>('SELECT id FROM accounts WHERE email = ? LIMIT 1', [
    normaliseEmail(email),
  ]);
  return row?.id ?? null;
}
