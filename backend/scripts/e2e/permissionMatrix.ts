import type { ApiResponse, Client, E2EContext, Json } from './context';

/**
 * permissionMatrix — every permission-guarded route, checked against its permission
 * (phase 8 of docs/unified-platform.md). The routes come from the routers themselves
 * (`src/routeCatalogue.ts`), so a route added tomorrow is in tomorrow's run.
 *
 *   refused  every route that names a permission refuses an account that holds none of the
 *            permissions of its application — before validation, and whatever its method;
 *   admitted every GET route admits an account that holds exactly one of its permissions
 *            and nothing else of that application;
 *   covered  no route under the Telecalling or HR office pages is left without a permission.
 *
 * Routes reachable only with a website cookie (enquiries and job applications) are left to
 * their own sections: the zero-permission accounts here sign in with app tokens.
 *
 * Path parameters are filled with an id that does not exist: what is asserted is the
 * permission check, which runs first, so a 404 or a 422 after it is still an admission.
 */

const MISSING_ID = '987654321';

export async function run(ctx: E2EContext): Promise<void> {
  console.log('\npermission matrix');

  const { check, utcDb, adminAsBearer: admin } = ctx;
  const { createApp } = await import('../../src/app');
  const { listRoutes } = await import('../../src/routeCatalogue');
  const { appOf } = await import('../../src/modules/accounts/rbac.catalogue');

  const rows = async (statement: string, params: unknown[] = []): Promise<Json[]> => {
    const [result] = (await utcDb.query(statement, params)) as [Json[], unknown];
    return result;
  };
  const must = (label: string, condition: boolean, detail?: unknown): void => {
    check(label, condition, detail);
    if (!condition) throw new Error(`fixture failed: ${label} — ${JSON.stringify(detail)}`);
  };
  const tag = Date.now().toString(36).slice(-5);

  const all = listRoutes(createApp());
  const guarded = all.filter((route) => route.permissions.length > 0);
  const tokenReachable = guarded.filter((route) => route.auth.some((kind) => kind !== 'website' && kind !== 'app-access'));
  must('the catalogue finds the guarded routes', guarded.length > 150, guarded.length);

  const unguarded = all.filter(
    (route) =>
      (route.path.startsWith('/api/admin/hr/') || route.path.startsWith('/api/admin/telecalling/')) && route.permissions.length === 0,
  );
  check(
    'no route under the Telecalling or HR office pages is left without a permission',
    unguarded.length === 0,
    unguarded.map((route) => `${route.method} ${route.path}`),
  );

  /* ------------------------------------------------------------ the accounts */

  // HR office: a supervisor (HR Management access by default) whose HR roles are one empty role.
  const office = await ctx.createSignedInEmployee({ name: 'PM Office', email: `pm.office.${tag}@example.test`, role: 'supervisor' });
  // Telecalling and platform: a telecaller, who holds no website permission at all.
  const staff = await ctx.createSignedInEmployee({
    name: 'PM Staff',
    email: `pm.staff.${tag}@example.test`,
    role: 'telecaller',
    companyPhone: `+9196${String(Date.now()).slice(-8)}`,
  });
  // The HR app: an employee, for the team routes.
  const employee = await ctx.createSignedInHrEmployee({ name: 'PM Employee', email: `pm.employee.${tag}@example.test` });

  const accountOf = async (table: string, id: number) => Number((await rows(`SELECT account_id FROM ${table} WHERE id = ?`, [id]))[0]?.account_id);
  const officeAccount = await accountOf('telecaller_users', office.id);
  const staffAccount = await accountOf('telecaller_users', staff.id);
  const employeeAccount = await accountOf('hr_users', employee.id);

  const makeRole = async (app: string, legacyRole?: string) => {
    const created = await admin.post('/admin/roles', {
      app,
      name: `Matrix ${app} ${tag}`,
      permissions: [],
      ...(legacyRole ? { legacyRole } : {}),
    });
    must(`an empty ${app} role is created`, created.status === 201, created.json);
    return Number(created.json.role?.id);
  };
  const roleIds: Record<string, number> = {
    hrm: await makeRole('hrm'),
    telecalling: await makeRole('telecalling', 'telecaller'),
    platform: await makeRole('platform'),
  };
  const give = async (account: number, app: string) => {
    const set = await admin.put(`/admin/accounts/${account}/roles/${app}`, { roleIds: [roleIds[app]] });
    must(`the matrix role is given (${app})`, set.status === 200, set.json);
  };
  await give(officeAccount, 'hrm');
  await give(employeeAccount, 'hrm');
  await give(staffAccount, 'telecalling');
  await give(staffAccount, 'platform');

  const setPermissions = async (app: string, codes: string[]) => {
    const current = ((await admin.get('/admin/roles')).json.roles as Json[]).find((role) => role.id === roleIds[app]);
    const patched = await admin.patch(`/admin/roles/${roleIds[app]}`, {
      name: current?.name,
      ...(app === 'telecalling' ? { legacyRole: 'telecaller' } : {}),
      permissions: codes,
      includes: [],
    });
    if (patched.status !== 200) throw new Error(`could not set the matrix role: ${JSON.stringify(patched.json)}`);
  };

  /** Who calls a route, by where it lives. */
  const clientFor = (path: string): Client | null => {
    if (path.startsWith('/api/admin/hr/')) return office.client;
    if (path.startsWith('/api/hr/')) return employee.client;
    if (path.startsWith('/api/admin/telecalling/') || path.startsWith('/api/mobile/')) return staff.client;
    if (path.startsWith('/api/admin/accounts') || path.startsWith('/api/admin/roles')) return staff.client;
    return null;
  };
  const concrete = (path: string) => path.replace(/^\/api/, '').replace(/:[A-Za-z]+/g, MISSING_ID);

  /* ----------------------------------------------------------------- refused */

  const notRefused: string[] = [];
  let refusedCount = 0;
  for (const route of tokenReachable) {
    const client = clientFor(route.path);
    if (!client) continue;
    const response: ApiResponse = await client.call(route.method, concrete(route.path), route.method === 'GET' ? undefined : {});
    if (response.status === 403) refusedCount += 1;
    else notRefused.push(`${route.method} ${route.path} → ${response.status} ${String(response.json?.code ?? '')}`);
  }
  check(
    `every guarded route refuses an account without its permission (${refusedCount} routes)`,
    notRefused.length === 0 && refusedCount > 150,
    notRefused,
  );

  /* ---------------------------------------------------------------- admitted */

  const notAdmitted: string[] = [];
  let admittedCount = 0;
  for (const route of tokenReachable.filter((entry) => entry.method === 'GET')) {
    const client = clientFor(route.path);
    if (!client) continue;
    const code = route.permissions[0]!;
    await setPermissions(appOf(code), [code]);
    const response = await client.get(concrete(route.path));
    if (response.status !== 403 && response.status !== 401) admittedCount += 1;
    else notAdmitted.push(`${route.method} ${route.path} with ${code} → ${response.status} ${String(response.json?.message ?? '')}`);
    await setPermissions(appOf(code), []);
  }
  check(
    `every guarded GET route admits an account holding just its permission (${admittedCount} routes)`,
    notAdmitted.length === 0 && admittedCount > 60,
    notAdmitted,
  );

  /* ---------------------------------------------------------------- clean up */

  for (const [app, account] of [
    ['hrm', officeAccount],
    ['hrm', employeeAccount],
    ['telecalling', staffAccount],
    ['platform', staffAccount],
  ] as const) {
    await admin.put(`/admin/accounts/${account}/roles/${app}`, { roleIds: null });
  }
  for (const id of Object.values(roleIds)) await admin.del(`/admin/roles/${id}`);
}
