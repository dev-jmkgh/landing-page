import type { E2EContext, Json } from './context';

/**
 * rbac — roles and permissions (migration 043, phase 3 of docs/unified-platform.md).
 *
 *   - the built-in roles hold exactly what their old ladder allowed;
 *   - only someone with `platform.roles.manage` sees or changes roles;
 *   - a custom role widens what a telecaller may do on the website, and nothing else;
 *   - a role can include another; a change to a role applies at once to its holders;
 *   - a built-in role can be tuned but not deleted, renamed to another level or switched
 *     off, and the super admin role cannot be edited;
 *   - choosing roles keeps the old role column in step, and an old screen's role change
 *     swaps the built-in level among chosen roles while keeping custom ones;
 *   - "use default" goes back to the roles the profiles give;
 *   - the HR app honours HR roles at once; the HR pages of the website honour office roles;
 *   - nobody changes their own roles; every change is audited.
 *
 * Fixtures are this section's own (`rb.*@example.test`).
 */

export async function run(ctx: E2EContext): Promise<void> {
  console.log('\nroles and permissions');

  const { check, utcDb, adminAsBearer: admin } = ctx;

  const rows = async (statement: string, params: unknown[] = []): Promise<Json[]> => {
    const [result] = (await utcDb.query(statement, params)) as [Json[], unknown];
    return result;
  };
  const must = (label: string, condition: boolean, detail?: unknown): void => {
    check(label, condition, detail);
    if (!condition) throw new Error(`fixture failed: ${label} — ${JSON.stringify(detail)}`);
  };
  const tag = Date.now().toString(36).slice(-5);
  const accountOf = async (table: string, id: number) =>
    Number((await rows(`SELECT account_id FROM ${table} WHERE id = ?`, [id]))[0]?.account_id);

  /* ---------------------------------------------------------- the built-ins */

  const catalogue = await admin.get('/admin/roles/catalogue');
  check(
    'the permission catalogue lists every app',
    catalogue.status === 200 &&
      (catalogue.json.permissions as Json[]).length >= 60 &&
      ['telecalling', 'hrm', 'enquiries', 'platform'].every((app) =>
        (catalogue.json.permissions as Json[]).some((permission) => permission.app === app),
      ),
    catalogue.json.permissions?.length,
  );

  const list = await admin.get('/admin/roles');
  const roles = (list.json.roles ?? []) as Json[];
  const role = (app: string, code: string) => roles.find((entry) => entry.app === app && entry.code === code);
  const supervisorRole = role('telecalling', 'supervisor');
  const managerRole = role('telecalling', 'manager');
  const adminRole = role('telecalling', 'admin');
  check(
    'the built-in Telecalling roles follow the old ladder',
    Boolean(supervisorRole && managerRole && adminRole) &&
      supervisorRole!.permissions.includes('telecalling.leads.view_all') &&
      !supervisorRole!.permissions.includes('telecalling.leads.bulk_assign') &&
      managerRole!.permissions.includes('telecalling.recordings.play') &&
      !managerRole!.permissions.includes('telecalling.employees.create') &&
      adminRole!.permissions.includes('telecalling.employees.create'),
    { supervisor: supervisorRole?.permissions?.length, manager: managerRole?.permissions?.length },
  );
  check(
    'the HR office roles split reading from running HR, and payroll is the admin’s alone',
    role('hrm', 'office_viewer')?.permissions.includes('hrm.employees.view') &&
      !role('hrm', 'office_viewer')?.permissions.includes('hrm.payroll.view') &&
      role('hrm', 'office_admin')?.permissions.includes('hrm.payroll.approve'),
  );

  const supervisor = await ctx.createSignedInEmployee({
    name: 'RB Supervisor',
    email: `rb.supervisor.${tag}@example.test`,
    role: 'supervisor',
  });
  check(
    'only an administrator sees or changes roles',
    (await supervisor.client.get('/admin/roles')).status === 403 &&
      (await supervisor.client.post('/admin/roles', { app: 'telecalling', name: 'Nope', permissions: [] })).status === 403,
  );

  /* ------------------------------------------- a custom role for a telecaller */

  const telecaller = await ctx.createSignedInEmployee({
    name: 'RB Telecaller',
    email: `rb.telecaller.${tag}@example.test`,
    role: 'telecaller',
    companyPhone: `+9198${String(Date.now()).slice(-8)}`,
  });
  const telecallerAccount = await accountOf('telecaller_users', telecaller.id);

  const defaults = await admin.get(`/admin/accounts/${telecallerAccount}/roles`);
  const tcDefault = (defaults.json.roles as Json[] | undefined)?.find((entry) => entry.app === 'telecalling');
  check(
    'with nothing chosen, a telecaller holds the built-in Telecaller role by default',
    tcDefault?.explicit === false && tcDefault?.roleIds?.length === 1 && tcDefault.roleIds[0] === role('telecalling', 'telecaller')?.id,
    tcDefault,
  );
  check(
    'and cannot read the website’s lead list',
    (await telecaller.client.get('/admin/telecalling/leads')).status === 403,
  );

  const badPermission = await admin.post('/admin/roles', {
    app: 'telecalling',
    name: 'Bad role',
    legacyRole: 'telecaller',
    permissions: ['hrm.payroll.view'],
  });
  check('a role cannot hold another app’s permission', badPermission.status === 400, badPermission.json);

  const reviewer = await admin.post('/admin/roles', {
    app: 'telecalling',
    name: `Lead reviewer ${tag}`,
    description: 'Reads every lead',
    legacyRole: 'telecaller',
    permissions: ['telecalling.leads.view_all', 'telecalling.dashboard.view'],
  });
  must('a custom role is created', reviewer.status === 201, reviewer.json);
  const reviewerId = Number(reviewer.json.role?.id);

  const assigned = await admin.put(`/admin/accounts/${telecallerAccount}/roles/telecalling`, { roleIds: [reviewerId] });
  check('it is chosen for the telecaller', assigned.status === 200 && assigned.json.roles?.explicit === true, assigned.json);
  check(
    'whose base level stays Telecaller, as the role says',
    (await rows('SELECT role FROM telecaller_users WHERE id = ?', [telecaller.id]))[0]?.role === 'telecaller',
  );
  check(
    'and who can now read the lead list, at once',
    (await telecaller.client.get('/admin/telecalling/leads')).status === 200,
  );
  check(
    'but nothing the role does not hold: assigning, or the staff list',
    (await telecaller.client.post('/admin/telecalling/leads/999999/assign', { assignedTo: telecaller.id })).status === 403 &&
      (await telecaller.client.get('/admin/telecalling/employees')).status === 403,
  );

  /* --------------------------------------------------------------- includes */

  const listener = await admin.post('/admin/roles', {
    app: 'telecalling',
    name: `Recording listener ${tag}`,
    legacyRole: 'telecaller',
    permissions: ['telecalling.recordings.play'],
  });
  must('a second role is created', listener.status === 201, listener.json);
  const listenerId = Number(listener.json.role?.id);
  check('without it, recordings are refused', (await telecaller.client.get('/admin/telecalling/recordings')).status === 403);

  const including = await admin.patch(`/admin/roles/${reviewerId}`, {
    name: `Lead reviewer ${tag}`,
    description: 'Reads every lead',
    legacyRole: 'telecaller',
    permissions: ['telecalling.leads.view_all', 'telecalling.dashboard.view'],
    includes: [listenerId],
  });
  check(
    'once the role includes another, its holders get that one’s permissions too',
    including.status === 200 && (await telecaller.client.get('/admin/telecalling/recordings')).status === 200,
    including.json,
  );
  const cycle = await admin.patch(`/admin/roles/${listenerId}`, {
    name: `Recording listener ${tag}`,
    legacyRole: 'telecaller',
    permissions: ['telecalling.recordings.play'],
    includes: [reviewerId],
  });
  check('two roles cannot include each other', cycle.status === 400, cycle.json);

  /* ------------------------------------------------------ tuning a built-in */

  const manager = await ctx.createSignedInEmployee({
    name: 'RB Manager',
    email: `rb.manager.${tag}@example.test`,
    role: 'manager',
  });
  must('a manager plays recordings', (await manager.client.get('/admin/telecalling/recordings')).status === 200);
  const withoutRecordings = managerRole!.permissions.filter((code: string) => code !== 'telecalling.recordings.play');
  const tuned = await admin.patch(`/admin/roles/${managerRole!.id}`, {
    name: managerRole!.name,
    description: managerRole!.description,
    legacyRole: 'manager',
    permissions: withoutRecordings,
    includes: [],
  });
  check(
    'taking a permission from the built-in Manager role applies to every manager at once',
    tuned.status === 200 && (await manager.client.get('/admin/telecalling/recordings')).status === 403,
    tuned.json,
  );
  await admin.patch(`/admin/roles/${managerRole!.id}`, {
    name: managerRole!.name,
    description: managerRole!.description,
    legacyRole: 'manager',
    permissions: managerRole!.permissions,
    includes: [],
  });
  check('and giving it back restores it', (await manager.client.get('/admin/telecalling/recordings')).status === 200);

  const relevel = await admin.patch(`/admin/roles/${managerRole!.id}`, {
    name: managerRole!.name,
    legacyRole: 'admin',
    permissions: managerRole!.permissions,
  });
  const switchOff = await admin.patch(`/admin/roles/${managerRole!.id}`, {
    name: managerRole!.name,
    legacyRole: 'manager',
    permissions: managerRole!.permissions,
    isActive: false,
  });
  check(
    'a built-in role keeps its base level, cannot be switched off or deleted',
    relevel.status === 400 && switchOff.status === 409 && (await admin.del(`/admin/roles/${managerRole!.id}`)).status === 409,
    { relevel: relevel.json, switchOff: switchOff.json },
  );
  const superAdmin = role('platform', 'super_admin');
  check(
    'the super admin role cannot be edited',
    (await admin.patch(`/admin/roles/${superAdmin?.id}`, { name: 'Lesser', permissions: [] })).status === 409,
  );

  /* -------------------------------------------- keeping the old column in step */

  const promote = await admin.put(`/admin/accounts/${telecallerAccount}/roles/telecalling`, {
    roleIds: [reviewerId, supervisorRole!.id],
  });
  check(
    'choosing the built-in Supervisor role moves their base level up to supervisor',
    promote.status === 200 && (await rows('SELECT role FROM telecaller_users WHERE id = ?', [telecaller.id]))[0]?.role === 'supervisor',
    promote.json,
  );
  const oldScreen = await admin.patch(`/admin/telecalling/employees/${telecaller.id}`, { role: 'manager' });
  const afterOldScreen = await admin.get(`/admin/accounts/${telecallerAccount}/roles`);
  const tcAfter = (afterOldScreen.json.roles as Json[]).find((entry) => entry.app === 'telecalling');
  check(
    'a role change on the old staff screen swaps the built-in level among the chosen roles, keeping the custom one',
    oldScreen.status === 200 &&
      tcAfter?.roleIds.includes(managerRole!.id) &&
      !tcAfter?.roleIds.includes(supervisorRole!.id) &&
      tcAfter?.roleIds.includes(reviewerId),
    { status: oldScreen.status, tcAfter },
  );

  const back = await admin.put(`/admin/accounts/${telecallerAccount}/roles/telecalling`, { roleIds: null });
  check(
    '"use default" goes back to the roles the profile gives',
    back.status === 200 && back.json.roles?.explicit === false && back.json.roles?.roleIds?.[0] === managerRole!.id,
    back.json,
  );

  /* -------------------------------------------------------------- HR roles */

  const hrPerson = await ctx.createSignedInHrEmployee({ name: 'RB HR Lead', email: `rb.hrlead.${tag}@example.test` });
  const hrAccount = await accountOf('hr_users', hrPerson.id);
  check('an HR employee cannot open the team screen', (await hrPerson.client.get('/hr/team/members')).status === 403);
  const teamLead = await admin.post('/admin/roles', {
    app: 'hrm',
    name: `Team lead ${tag}`,
    legacyRole: 'hr_manager',
    permissions: ['hrm.team.manage'],
  });
  must('an HR role is created', teamLead.status === 201, teamLead.json);
  await admin.put(`/admin/accounts/${hrAccount}/roles/hrm`, { roleIds: [Number(teamLead.json.role?.id)] });
  check(
    'given it, they open the team screen at once, and their HR app level follows',
    (await hrPerson.client.get('/hr/team/members')).status === 200 &&
      (await rows('SELECT role FROM hr_users WHERE id = ?', [hrPerson.id]))[0]?.role === 'hr_manager',
  );

  const supervisorAccount = await accountOf('telecaller_users', supervisor.id);
  const deptName = `RB Dept ${tag}`;
  check(
    'a telecalling supervisor reads the HR pages of the website but cannot change them',
    (await supervisor.client.get('/admin/hr/departments')).status === 200 &&
      (await supervisor.client.post('/admin/hr/departments', { name: deptName })).status === 403,
  );
  const orgEditor = await admin.post('/admin/roles', {
    app: 'hrm',
    name: `Organisation editor ${tag}`,
    permissions: ['hrm.organisation.manage'],
    includes: [role('hrm', 'office_viewer')!.id],
  });
  await admin.put(`/admin/accounts/${supervisorAccount}/roles/hrm`, { roleIds: [Number(orgEditor.json.role?.id)] });
  const deptCreated = await supervisor.client.post('/admin/hr/departments', { name: deptName });
  check(
    'with a role that adds just that, they can add a department — and still read the rest',
    deptCreated.status === 201 && (await supervisor.client.get('/admin/hr/employees')).status === 200,
    deptCreated.json,
  );
  check(
    'but not what the role does not hold',
    (await supervisor.client.get('/admin/hr/payroll/runs')).status === 403,
  );

  /* -------------------------------------------------------- guard rails */

  const adminAccount = await accountOf('telecaller_users', ctx.adminId);
  const ownRoles = await admin.put(`/admin/accounts/${adminAccount}/roles/telecalling`, { roleIds: [reviewerId] });
  check('nobody changes their own roles', ownRoles.status === 409 && ownRoles.json.code === 'own_account', ownRoles.json);
  check(
    'the changes are in the audit log',
    Number(
      (await rows("SELECT COUNT(*) AS n FROM audit_logs WHERE action IN ('role_created', 'role_updated', 'account_roles_changed')"))[0]?.n,
    ) >= 6,
  );

  await admin.put(`/admin/accounts/${supervisorAccount}/roles/hrm`, { roleIds: null });
  const deleted = await admin.del(`/admin/roles/${listenerId}`);
  check(
    'deleting a custom role takes it from whoever held it, and from roles that included it',
    deleted.status === 200 &&
      (await rows('SELECT COUNT(*) AS n FROM role_includes WHERE included_role_id = ?', [listenerId]))[0]?.n === 0,
    deleted.json,
  );
}
