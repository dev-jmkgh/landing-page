import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Request, RequestHandler } from 'express';
import { query, queryOne, withTransaction } from '../../db/pool';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../../utils/httpError';
import { logger } from '../../utils/logger';
import { isRootAdminEmail } from './account.service';
import {
  appOf,
  defaultRoleCodes,
  HR_APP_LADDER,
  legacyAllows,
  PERMISSION_CODES,
  PERMISSIONS,
  RBAC_APPS,
  SYSTEM_ROLES,
  TELECALLING_LADDER,
  type RbacApp,
} from './rbac.catalogue';

/**
 * Roles and permissions (migration 043): who may do what, checked on the server for every
 * protected operation.
 *
 * An account's roles in an application are an administrator's explicit choice when one
 * has been made (`account_roles`), and otherwise the ones its profiles gave it before
 * roles existed (`defaultRoleCodes`). Its permissions are the union of those roles' own
 * permissions and of every role they include. The configured root administrator, and an
 * account holding a role that grants everything, have every permission.
 *
 * Role definitions are cached in memory: they change only through this module, which
 * drops the cache when it changes them. An account's roles are read per request.
 */

export type PermissionSet = ReadonlySet<string> | 'all';

/* -------------------------------------------------------------------------- */
/* The catalogue in the database                                               */
/* -------------------------------------------------------------------------- */

type CachedRole = {
  id: number;
  app: RbacApp;
  code: string;
  name: string;
  description: string | null;
  legacyRole: string | null;
  isSystem: boolean;
  grantsAll: boolean;
  isActive: boolean;
  /** Its own permissions. */
  own: Set<string>;
  includes: number[];
  /** Its own, plus every included role's, resolved. */
  effective: Set<string>;
};

type RoleCache = { byId: Map<number, CachedRole>; byAppCode: Map<string, number> };

let cache: Promise<RoleCache> | null = null;
let synced: Promise<void> | null = null;

/** Drops the cached role definitions; the next check reloads them. */
export function invalidateRoles(): void {
  cache = null;
}

/**
 * Brings the `permissions` and built-in `roles` tables in step with the catalogue, once
 * per process. A permission new to the database is given to the built-in roles in its
 * `grants`; a built-in role new to the database is given all its catalogue permissions.
 * Nothing an administrator changed is undone: an existing role keeps its permissions.
 */
export function ensureRbac(): Promise<void> {
  if (!synced) {
    synced = syncCatalogue().catch((error) => {
      synced = null;
      throw error;
    });
  }
  return synced;
}

async function syncCatalogue(): Promise<void> {
  await withTransaction(async (connection) => {
    const [existingPerms] = await connection.execute<RowDataPacket[]>('SELECT code FROM permissions');
    const knownPerms = new Set(existingPerms.map((row) => String(row.code)));
    const [existingRoles] = await connection.execute<RowDataPacket[]>('SELECT app, code FROM roles WHERE is_system = 1');
    const knownRoles = new Set(existingRoles.map((row) => `${row.app}:${row.code}`));

    let order = 0;
    for (const permission of PERMISSIONS) {
      order += 10;
      await connection.execute(
        `INSERT INTO permissions (code, app, module, action, label, sort_order)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE app = VALUES(app), module = VALUES(module), action = VALUES(action),
                                 label = VALUES(label), sort_order = VALUES(sort_order)`,
        [permission.code, permission.app, permission.module, permission.action, permission.label, order],
      );
    }

    for (const role of SYSTEM_ROLES) {
      await connection.execute(
        `INSERT INTO roles (app, code, name, description, legacy_role, is_system, grants_all, is_active)
         VALUES (?, ?, ?, ?, ?, 1, ?, 1)
         ON DUPLICATE KEY UPDATE legacy_role = VALUES(legacy_role), is_system = 1, grants_all = VALUES(grants_all)`,
        [role.app, role.code, role.name, role.description, role.legacyRole, role.grantsAll ? 1 : 0],
      );
    }

    // Grants: a new permission to its built-in roles; a new built-in role to all of its own.
    for (const permission of PERMISSIONS) {
      for (const roleCode of permission.grants) {
        const roleIsNew = !knownRoles.has(`${permission.app}:${roleCode}`);
        if (knownPerms.has(permission.code) && !roleIsNew) continue;
        await connection.execute(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id)
           SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code = ?
            WHERE r.app = ? AND r.code = ?`,
          [permission.code, permission.app, roleCode],
        );
      }
    }
  });
  invalidateRoles();
  logger.info('Roles and permissions catalogue in step', { permissions: PERMISSIONS.length, roles: SYSTEM_ROLES.length });
}

async function loadRoles(): Promise<RoleCache> {
  await ensureRbac();
  const roles = await query<RowDataPacket>(
    'SELECT id, app, code, name, description, legacy_role, is_system, grants_all, is_active FROM roles',
  );
  const grants = await query<RowDataPacket>(
    'SELECT rp.role_id, p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id',
  );
  const includes = await query<RowDataPacket>('SELECT role_id, included_role_id FROM role_includes');

  const byId = new Map<number, CachedRole>();
  const byAppCode = new Map<string, number>();
  for (const row of roles) {
    const role: CachedRole = {
      id: Number(row.id),
      app: row.app as RbacApp,
      code: String(row.code),
      name: String(row.name),
      description: row.description ?? null,
      legacyRole: row.legacy_role ?? null,
      isSystem: Number(row.is_system) === 1,
      grantsAll: Number(row.grants_all) === 1,
      isActive: Number(row.is_active) === 1,
      own: new Set(),
      includes: [],
      effective: new Set(),
    };
    byId.set(role.id, role);
    byAppCode.set(`${role.app}:${role.code}`, role.id);
  }
  for (const row of grants) byId.get(Number(row.role_id))?.own.add(String(row.code));
  for (const row of includes) byId.get(Number(row.role_id))?.includes.push(Number(row.included_role_id));

  // Resolve inclusion, depth-first with a visited set so a cycle cannot loop.
  for (const role of byId.values()) {
    const seen = new Set<number>();
    const walk = (id: number) => {
      if (seen.has(id)) return;
      seen.add(id);
      const current = byId.get(id);
      if (!current || !current.isActive) return;
      for (const code of current.own) role.effective.add(code);
      for (const next of current.includes) walk(next);
    };
    walk(role.id);
  }
  return { byId, byAppCode };
}

function roles(): Promise<RoleCache> {
  if (!cache) {
    cache = loadRoles().catch((error) => {
      cache = null;
      throw error;
    });
  }
  return cache;
}

/* -------------------------------------------------------------------------- */
/* An account's roles and permissions                                          */
/* -------------------------------------------------------------------------- */

interface AccountRoleRow extends RowDataPacket {
  email: string;
  tc_role: string | null;
  hr_role: string | null;
  has_admin: number;
  explicit_app: string | null;
  explicit_platform: string | null;
}

const ids = (list: string | null): number[] => (list ? list.split(',').map(Number).filter(Number.isInteger) : []);

async function accountRoleRow(accountId: number, app: RbacApp): Promise<AccountRoleRow | null> {
  return queryOne<AccountRoleRow>(
    `SELECT a.email,
            (SELECT t.role FROM telecaller_users t WHERE t.account_id = a.id LIMIT 1) AS tc_role,
            (SELECT h.role FROM hr_users h WHERE h.account_id = a.id AND h.deleted_at IS NULL LIMIT 1) AS hr_role,
            EXISTS (SELECT 1 FROM admin_users w WHERE w.account_id = a.id) AS has_admin,
            (SELECT GROUP_CONCAT(ar.role_id) FROM account_roles ar WHERE ar.account_id = a.id AND ar.app = ?) AS explicit_app,
            (SELECT GROUP_CONCAT(ar.role_id) FROM account_roles ar WHERE ar.account_id = a.id AND ar.app = 'platform') AS explicit_platform
       FROM accounts a WHERE a.id = ?`,
    [app, accountId],
  );
}

function profileOf(row: AccountRoleRow) {
  return { telecallingRole: row.tc_role, hrRole: row.hr_role, hasWebsite: Number(row.has_admin) === 1 };
}

function roleIdsFor(app: RbacApp, row: AccountRoleRow, explicit: string | null, cached: RoleCache): number[] {
  const chosen = ids(explicit);
  if (chosen.length > 0) return chosen;
  return defaultRoleCodes(app, profileOf(row))
    .map((code) => cached.byAppCode.get(`${app}:${code}`))
    .filter((id): id is number => id !== undefined);
}

/**
 * The permissions an account holds in one application. `'all'` for the root
 * administrator and for an account with a role that grants everything.
 */
export async function permissionsFor(accountId: number | null, app: RbacApp): Promise<PermissionSet> {
  // The root administrator signed in from the environment, with no account at all.
  if (accountId === null) return 'all';
  const cached = await roles();
  const row = await accountRoleRow(accountId, app);
  if (!row) return new Set();
  if (isRootAdminEmail(row.email)) return 'all';

  const platformRoles = roleIdsFor('platform', row, row.explicit_platform, cached);
  if (platformRoles.some((id) => cached.byId.get(id)?.isActive && cached.byId.get(id)?.grantsAll)) return 'all';

  const granted = new Set<string>();
  const roleIds = app === 'platform' ? platformRoles : roleIdsFor(app, row, row.explicit_app, cached);
  for (const id of roleIds) {
    const role = cached.byId.get(id);
    if (!role || !role.isActive) continue;
    if (role.grantsAll) return 'all';
    for (const code of role.effective) if (appOf(code) === app) granted.add(code);
  }
  return granted;
}

export function holds(set: PermissionSet, code: string): boolean {
  return set === 'all' || set.has(code);
}

/**
 * For service code: whether an actor may do something. The middleware loads the actor's
 * permissions; an actor built anywhere else (a scheduled job, a fixture) falls back to
 * today's ladder for its role, so nothing outside a request can gain access by omission.
 */
export function can(actor: { role: string; permissions?: PermissionSet }, code: string): boolean {
  if (actor.permissions) return holds(actor.permissions, code);
  return legacyAllows(actor.role, code);
}

/* -------------------------------------------------------------------------- */
/* The route guard                                                             */
/* -------------------------------------------------------------------------- */

const REQUEST_CACHE = Symbol('permissions');
type CachingRequest = Request & { [REQUEST_CACHE]?: Map<RbacApp, Promise<PermissionSet>> };

/** The signed-in account's permissions in one application, read once per request. */
export function requestPermissions(request: Request, app: RbacApp): Promise<PermissionSet> {
  const holder = request as CachingRequest;
  holder[REQUEST_CACHE] ??= new Map();
  const existing = holder[REQUEST_CACHE].get(app);
  if (existing) return existing;
  const loaded = permissionsFor(request.accountId ?? null, app);
  holder[REQUEST_CACHE].set(app, loaded);
  return loaded;
}

/**
 * Requires one of the named permissions (all from one application). Applied after the
 * middleware that identified the account — `requireActor`, `requireHrActor` or
 * `requireAuth` — so `request.accountId` is set.
 */
export function requirePermission(...codes: [string, ...string[]]): RequestHandler {
  for (const code of codes) {
    if (!PERMISSION_CODES.has(code)) throw new Error(`Unknown permission ${code}`);
  }
  const app = appOf(codes[0]);
  const guard: RequestHandler & { permissionCodes?: readonly string[] } = (request, _response, next) => {
    if (request.accountId === undefined) {
      next(unauthorized());
      return;
    }
    requestPermissions(request, app)
      .then((set) => {
        if (codes.some((code) => holds(set, code))) next();
        else next(forbidden('You do not have permission to do that.'));
      })
      .catch(next);
  };
  // Read by the route catalogue (phase 8): the API reference and the permission matrix test.
  guard.permissionCodes = codes;
  return guard;
}

/** Every permission the account holds, across applications, for the website's menus. */
export async function allPermissionsFor(accountId: number | null): Promise<string[]> {
  const result: string[] = [];
  for (const app of RBAC_APPS) {
    const set = await permissionsFor(accountId, app);
    if (set === 'all') return PERMISSIONS.map((permission) => permission.code);
    result.push(...set);
  }
  return result;
}

/* -------------------------------------------------------------------------- */
/* Administration: roles                                                       */
/* -------------------------------------------------------------------------- */

export type RoleSummary = {
  id: number;
  app: RbacApp;
  code: string;
  name: string;
  description: string | null;
  legacyRole: string | null;
  isSystem: boolean;
  grantsAll: boolean;
  isActive: boolean;
  permissions: string[];
  includes: number[];
  /** Accounts that hold it by an administrator's choice. */
  assignedCount: number;
};

export async function listRoles(app?: RbacApp): Promise<RoleSummary[]> {
  const cached = await roles();
  const counts = await query<RowDataPacket>('SELECT role_id, COUNT(*) AS n FROM account_roles GROUP BY role_id');
  const countOf = new Map(counts.map((row) => [Number(row.role_id), Number(row.n)]));
  return [...cached.byId.values()]
    .filter((role) => !app || role.app === app)
    .sort((a, b) => a.app.localeCompare(b.app) || Number(b.isSystem) - Number(a.isSystem) || a.name.localeCompare(b.name))
    .map((role) => ({
      id: role.id,
      app: role.app,
      code: role.code,
      name: role.name,
      description: role.description,
      legacyRole: role.legacyRole,
      isSystem: role.isSystem,
      grantsAll: role.grantsAll,
      isActive: role.isActive,
      permissions: [...role.own].sort(),
      includes: [...role.includes],
      assignedCount: countOf.get(role.id) ?? 0,
    }));
}

export async function findRole(id: number): Promise<RoleSummary | null> {
  return (await listRoles()).find((role) => role.id === id) ?? null;
}

export type RoleInput = {
  name: string;
  description: string | null;
  legacyRole: string | null;
  permissions: string[];
  includes: number[];
  isActive?: boolean;
};

const LEGACY_FOR: Partial<Record<RbacApp, readonly string[]>> = {
  telecalling: TELECALLING_LADDER,
  hrm: HR_APP_LADDER,
};

async function checkRoleInput(app: RbacApp, input: RoleInput, selfId: number | null): Promise<void> {
  const cached = await roles();
  const bad = input.permissions.filter((code) => !PERMISSION_CODES.has(code) || appOf(code) !== app);
  if (bad.length > 0) throw badRequest('Some permissions do not belong to this app.', { permissions: bad.join(', ') });

  if (input.legacyRole !== null) {
    const allowed = LEGACY_FOR[app] ?? [];
    if (!allowed.includes(input.legacyRole)) {
      throw badRequest('That base level does not exist in this app.', { legacyRole: 'Choose a level from the list.' });
    }
  }

  for (const includedId of input.includes) {
    const included = cached.byId.get(includedId);
    if (!included || included.app !== app) {
      throw badRequest('A role can only include roles from the same app.', { includes: 'Choose roles from this app.' });
    }
    if (selfId !== null && includedId === selfId) {
      throw badRequest('A role cannot include itself.', { includes: 'A role cannot include itself.' });
    }
  }
  // A cycle (A includes B includes A) would make both roles hold each other's permissions
  // forever; refused rather than silently resolved.
  if (selfId !== null) {
    const reaches = (from: number, seen = new Set<number>()): boolean => {
      if (from === selfId) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      return (cached.byId.get(from)?.includes ?? []).some((next) => reaches(next, seen));
    };
    if (input.includes.some((id) => reaches(id))) {
      throw badRequest('That would make the roles include each other.', { includes: 'Remove the role that includes this one.' });
    }
  }
}

async function writeRolePermissions(connection: PoolConnection, roleId: number, input: RoleInput): Promise<void> {
  await connection.execute('DELETE FROM role_permissions WHERE role_id = ?', [roleId]);
  for (const code of new Set(input.permissions)) {
    await connection.execute(
      'INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code = ?',
      [roleId, code],
    );
  }
  await connection.execute('DELETE FROM role_includes WHERE role_id = ?', [roleId]);
  for (const included of new Set(input.includes)) {
    await connection.execute('INSERT INTO role_includes (role_id, included_role_id) VALUES (?, ?)', [roleId, included]);
  }
}

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'role'
  );
}

/** A custom role. Its code is made from its name, unique within the app. */
export async function createRole(app: RbacApp, input: RoleInput, byName: string | null): Promise<RoleSummary> {
  await checkRoleInput(app, input, null);
  const id = await withTransaction(async (connection) => {
    const base = `custom_${slug(input.name)}`;
    let code = base;
    for (let n = 2; ; n += 1) {
      const [taken] = await connection.execute<RowDataPacket[]>('SELECT 1 FROM roles WHERE app = ? AND code = ?', [app, code]);
      if (taken.length === 0) break;
      code = `${base}_${n}`;
    }
    const [created] = await connection.execute<ResultSetHeader>(
      `INSERT INTO roles (app, code, name, description, legacy_role, is_system, grants_all, is_active, created_by_name)
       VALUES (?, ?, ?, ?, ?, 0, 0, 1, ?)`,
      [app, code, input.name, input.description, input.legacyRole, byName ? byName.slice(0, 120) : null],
    );
    await writeRolePermissions(connection, created.insertId, input);
    return created.insertId;
  });
  invalidateRoles();
  return (await findRole(id))!;
}

/**
 * Edits a role. A built-in role's permissions and includes may change — that is how an
 * organisation tunes the defaults — but not its base level, and it cannot be switched off.
 */
export async function updateRole(id: number, input: RoleInput): Promise<RoleSummary> {
  const before = await findRole(id);
  if (!before) throw notFound('Role not found.');
  if (before.grantsAll) throw conflict('The super admin role holds every permission and cannot be edited.', 'role_locked');
  if (before.isSystem && input.legacyRole !== before.legacyRole) {
    throw badRequest('A built-in role keeps its base level.', { legacyRole: 'A built-in role keeps its base level.' });
  }
  if (before.isSystem && input.isActive === false) {
    throw conflict('A built-in role cannot be switched off.', 'role_locked');
  }
  await checkRoleInput(before.app, input, id);

  await withTransaction(async (connection) => {
    await connection.execute(
      'UPDATE roles SET name = ?, description = ?, legacy_role = ?, is_active = ? WHERE id = ?',
      [input.name, input.description, input.legacyRole, input.isActive === false ? 0 : 1, id],
    );
    await writeRolePermissions(connection, id, input);
  });
  invalidateRoles();
  return (await findRole(id))!;
}

/** Deletes a custom role, and with it every account's assignment of it. */
export async function deleteRole(id: number): Promise<{ role: RoleSummary; unassigned: number }> {
  const role = await findRole(id);
  if (!role) throw notFound('Role not found.');
  if (role.isSystem) throw conflict('A built-in role cannot be deleted.', 'role_locked');
  const unassigned = await withTransaction(async (connection) => {
    const [removed] = await connection.execute<ResultSetHeader>('DELETE FROM account_roles WHERE role_id = ?', [id]);
    await connection.execute('DELETE FROM roles WHERE id = ?', [id]);
    return removed.affectedRows;
  });
  invalidateRoles();
  return { role, unassigned };
}

/* -------------------------------------------------------------------------- */
/* Administration: an account's roles                                          */
/* -------------------------------------------------------------------------- */

export type AccountAppRoles = {
  app: RbacApp;
  /** True when an administrator chose them; false when they follow the profiles. */
  explicit: boolean;
  roleIds: number[];
};

export async function accountRoles(accountId: number): Promise<AccountAppRoles[]> {
  const cached = await roles();
  const result: AccountAppRoles[] = [];
  for (const app of RBAC_APPS) {
    const row = await accountRoleRow(accountId, app);
    if (!row) throw notFound('Account not found.');
    const explicit = ids(app === 'platform' ? row.explicit_platform : row.explicit_app);
    result.push({
      app,
      explicit: explicit.length > 0,
      roleIds: explicit.length > 0 ? explicit : roleIdsFor(app, row, null, cached),
    });
  }
  return result;
}

/**
 * Sets an account's roles in one application, or — with `null` — goes back to the roles
 * its profiles give it. Keeps the older role column in step with the highest base level
 * among the roles chosen, so the phone apps see the same level the server enforces.
 */
export async function setAccountRoles(
  accountId: number,
  app: RbacApp,
  roleIds: number[] | null,
  byName: string | null,
): Promise<AccountAppRoles> {
  const cached = await roles();
  if (roleIds !== null) {
    if (roleIds.length === 0) throw badRequest('Choose at least one role, or go back to the default.', { roleIds: 'Choose at least one role.' });
    for (const id of roleIds) {
      const role = cached.byId.get(id);
      if (!role || role.app !== app) throw badRequest('A role does not belong to this app.', { roleIds: 'Choose roles from this app.' });
      if (!role.isActive) throw badRequest(`${role.name} is switched off.`, { roleIds: `${role.name} is switched off.` });
    }
  }

  await withTransaction(async (connection) => {
    await connection.execute('DELETE FROM account_roles WHERE account_id = ? AND app = ?', [accountId, app]);
    if (roleIds === null) return;
    for (const id of new Set(roleIds)) {
      await connection.execute(
        `INSERT INTO account_roles (account_id, role_id, app, granted_by_name, granted_at) VALUES (?, ?, ?, ?, NOW())`,
        [accountId, id, app, byName ? byName.slice(0, 120) : null],
      );
    }
    const ladder = LEGACY_FOR[app];
    if (!ladder) return;
    const level = roleIds
      .map((id) => cached.byId.get(id)?.legacyRole ?? null)
      .filter((legacy): legacy is string => legacy !== null && ladder.includes(legacy))
      .sort((a, b) => ladder.indexOf(b) - ladder.indexOf(a))[0];
    if (!level) return;
    const table = app === 'telecalling' ? 'telecaller_users' : 'hr_users';
    await connection.execute(`UPDATE ${table} SET role = ? WHERE account_id = ?`, [level, accountId]);
  });

  return (await accountRoles(accountId)).find((entry) => entry.app === app)!;
}

/**
 * The other direction: a role column changed by an older screen (Telecalling → Employees,
 * HR → Employees). When an administrator has chosen this account's roles in that app, the
 * built-in level role among them is swapped for the new level; custom roles stay. With no
 * choice made, nothing to do — the default follows the column by itself.
 */
export async function syncLegacyRole(
  connection: PoolConnection | null,
  accountId: number | null,
  app: 'telecalling' | 'hrm',
  level: string,
): Promise<void> {
  if (accountId === null) return;
  const cached = await roles();
  const ladder = LEGACY_FOR[app]!;
  const levelRoleId = cached.byAppCode.get(`${app}:${level}`);
  const run = async (db: PoolConnection) => {
    const [rows] = await db.execute<RowDataPacket[]>('SELECT role_id FROM account_roles WHERE account_id = ? AND app = ?', [
      accountId,
      app,
    ]);
    if (rows.length === 0 || levelRoleId === undefined) return;
    for (const row of rows) {
      const role = cached.byId.get(Number(row.role_id));
      if (role?.isSystem && role.legacyRole && ladder.includes(role.legacyRole)) {
        await db.execute('DELETE FROM account_roles WHERE account_id = ? AND role_id = ?', [accountId, role.id]);
      }
    }
    await db.execute(
      `INSERT IGNORE INTO account_roles (account_id, role_id, app, granted_by_name, granted_at) VALUES (?, ?, ?, NULL, NOW())`,
      [accountId, levelRoleId, app],
    );
  };
  if (connection) await run(connection);
  else await withTransaction(run);
}

/** The permission catalogue, for the roles screen. */
export function catalogue() {
  return PERMISSIONS.map(({ code, app, module, action, label }) => ({ code, app, module, action, label }));
}
