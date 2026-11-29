import type { ApiResponse, E2EContext, Json } from './context';

/**
 * hrSelfService — the website for every account (phase 7 of docs/unified-platform.md).
 *
 *   - an HR employee with no other profile signs in to the website, and the session says
 *     who they are for self-service — and offers no HR office pages they cannot open;
 *   - the HR app's own endpoints answer the website session as that employee: reads, and
 *     writes with the CSRF header (and refused without it); punching stays on the phone;
 *   - a manager decides from the same inbox on the website, as themselves;
 *   - someone with nothing on the website is told so, but only once the password is right;
 *   - HR staff with no telecalling profile use the HR office pages their roles allow,
 *     acting as their HR profile, and the audit log carries their account.
 */

const SEED_PASSWORD = 'correct-horse-battery';

export async function run(ctx: E2EContext): Promise<void> {
  console.log('\nhr self-service on the website');

  const { check, utcDb, adminAsBearer: admin, base, makeClient } = ctx;
  const cal = await import('../../src/modules/hr/calendar/calendar.service');

  const rows = async (statement: string, params: unknown[] = []): Promise<Json[]> => {
    const [result] = (await utcDb.query(statement, params)) as [Json[], unknown];
    return result;
  };
  const must = (label: string, condition: boolean, detail?: unknown): void => {
    check(label, condition, detail);
    if (!condition) throw new Error(`fixture failed: ${label} — ${JSON.stringify(detail)}`);
  };
  const items = (response: ApiResponse): Json[] => (Array.isArray(response.json?.items) ? (response.json.items as Json[]) : []);
  const tag = Date.now().toString(36).slice(-5);
  let keySeq = 0;
  const clientKey = () => `self-e2e-${Date.now().toString(36)}-${(keySeq += 1)}`;
  const today = cal.companyToday();

  /** Signs in on the website; returns a client carrying the cookie, with and without the CSRF header. */
  const websiteSignIn = async (email: string, password: string) => {
    const response = await fetch(`${base}/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const json = (await response.json().catch(() => ({}))) as Json;
    const cookies = response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const client = makeClient(base);
    const call = (method: string, path: string, body?: unknown): Promise<ApiResponse> =>
      client.call(method, path, body, { Cookie: cookies, 'X-CSRF-Token': String(json.csrfToken ?? '') });
    const callWithoutCsrf = (method: string, path: string, body?: unknown): Promise<ApiResponse> =>
      client.call(method, path, body, { Cookie: cookies });
    return { status: response.status, json, call, callWithoutCsrf };
  };

  /* ------------------------------------------------------------ fixtures */

  const manager = await ctx.createSignedInHrEmployee({
    name: `Mira Manager ${tag}`,
    email: `ss.manager.${tag}@example.test`,
    role: 'hr_manager',
  });
  const employee = await ctx.createSignedInHrEmployee({
    name: `Eli Employee ${tag}`,
    email: `ss.employee.${tag}@example.test`,
    managerId: manager.id,
    joiningDate: '2024-01-01',
  });
  const officeHr = await ctx.createSignedInHrEmployee({ name: `Orla Office ${tag}`, email: `ss.office.${tag}@example.test` });
  const telecaller = await ctx.createSignedInEmployee({
    name: 'SS Telecaller',
    email: `ss.telecaller.${tag}@example.test`,
    role: 'telecaller',
    companyPhone: `+9197${String(Date.now()).slice(-8)}`,
  });
  void telecaller;

  const workingDays: string[] = [];
  for (let date = cal.addDays(today, 3); workingDays.length < 3; date = cal.addDays(date, 1)) {
    if ((await cal.countLeaveDays(employee.id, date, date, 'none')).days === 1) workingDays.push(date);
  }
  const wfh = items(await admin.get('/admin/hr/leave-types')).find((type) => type.kind === 'wfh' && type.isActive === true);
  must('there is a work-from-home type', Boolean(wfh));

  /* ------------------------------------------------------- an HR employee */

  const web = await websiteSignIn(`ss.employee.${tag}@example.test`, SEED_PASSWORD);
  check('an HR employee signs in to the website', web.status === 200, web.json);
  const session = await web.call('GET', '/admin/auth/session');
  const appCodes = ((session.json.apps as Json[] | undefined) ?? []).map((app) => app.code);
  check(
    'the session says who they are for self-service, and offers no office pages they cannot open',
    session.json.selfService?.hr?.userId === employee.id &&
      session.json.selfService?.hr?.isManager === false &&
      !appCodes.includes('hrm') &&
      !appCodes.includes('telecalling'),
    { selfService: session.json.selfService, apps: appCodes },
  );

  const dashboard = await web.call('GET', '/hr/dashboard');
  const myLeave = await web.call('GET', '/hr/leave/requests?pageSize=5');
  check('the HR app’s endpoints answer the website session as them', dashboard.status === 200 && myLeave.status === 200, {
    dashboard: dashboard.status,
    myLeave: myLeave.json,
  });

  const noCsrf = await web.callWithoutCsrf('POST', '/hr/permissions/requests', {
    workDate: workingDays[0],
    startTime: '10:00',
    endTime: '11:00',
    reason: 'Doctor',
    clientKey: clientKey(),
  });
  const withCsrf = await web.call('POST', '/hr/permissions/requests', {
    workDate: workingDays[0],
    startTime: '10:00',
    endTime: '11:00',
    reason: 'Doctor',
    clientKey: clientKey(),
  });
  check(
    'a write needs the CSRF header, and with it goes through as them',
    noCsrf.status === 403 && withCsrf.status === 201 && withCsrf.json.request?.userId === employee.id,
    { noCsrf: noCsrf.json, withCsrf: withCsrf.json },
  );
  const punch = await web.call('POST', '/hr/attendance/check-in', { coordinate: { latitude: 12.97, longitude: 77.59 } });
  check('checking in stays on the phone', punch.status === 403 && /phone/.test(String(punch.json.message)), punch.json);
  check('the office pages stay closed to them', (await web.call('GET', '/admin/hr/employees')).status === 403);

  /* --------------------------------------------------- a manager on the website */

  const wfhAsked = await web.call('POST', '/hr/leave/requests', {
    leaveTypeId: Number(wfh!.id),
    startDate: workingDays[1],
    endDate: workingDays[1],
    halfDay: 'none',
    reason: 'Plumber visit',
    clientKey: clientKey(),
  });
  must('work from home is asked for from the website', wfhAsked.status === 201, wfhAsked.json);
  const wfhId = Number(wfhAsked.json.request?.id);

  const managerWeb = await websiteSignIn(`ss.manager.${tag}@example.test`, SEED_PASSWORD);
  must('the manager signs in to the website', managerWeb.status === 200, managerWeb.json);
  const managerSession = await managerWeb.call('GET', '/admin/auth/session');
  check('their session says they manage a team', managerSession.json.selfService?.hr?.isManager === true, managerSession.json.selfService);
  const managerInbox = await managerWeb.call('GET', '/approvals/inbox');
  const task = items(managerInbox).find((item) => item.recordType === 'leave_request' && item.recordId === wfhId);
  check('the request is in their inbox on the website', task?.reason === 'assigned', items(managerInbox));
  const decided = await managerWeb.call('POST', `/approvals/tasks/${task?.taskId}/approve`, { note: 'Fine from the web' });
  const leaveRow = (await rows('SELECT status, reviewer_type, reviewer_name FROM hr_leave_requests WHERE id = ?', [wfhId]))[0];
  check(
    'they decide it there, as themselves',
    decided.status === 200 &&
      leaveRow?.status === 'approved' &&
      leaveRow?.reviewer_type === 'manager' &&
      leaveRow?.reviewer_name === `Mira Manager ${tag}`,
    { decided: decided.json, leaveRow },
  );
  const managerAccount = Number((await rows('SELECT account_id FROM hr_users WHERE id = ?', [manager.id]))[0]?.account_id);
  check(
    'and the audit log carries their account',
    (await rows("SELECT id FROM audit_logs WHERE action = 'hr_leave_approved' AND entity_id = ? AND account_id = ?", [wfhId, managerAccount]))
      .length === 1,
  );

  /* ------------------------------------------------- nothing on the website */

  const nothing = await websiteSignIn(`ss.telecaller.${tag}@example.test`, SEED_PASSWORD);
  const nothingWrong = await websiteSignIn(`ss.telecaller.${tag}@example.test`, `${SEED_PASSWORD}-not-it`);
  check(
    'a telecaller with nothing on the website is told so — only with the right password',
    nothing.status === 403 &&
      nothing.json.code === 'no_website_access' &&
      nothingWrong.status === 401 &&
      nothingWrong.json.message === 'Incorrect email or password.',
    { nothing: nothing.json, nothingWrong: nothingWrong.json },
  );

  /* ------------------------------------------- HR staff with no telecalling profile */

  const roles = ((await admin.get('/admin/roles')).json.roles as Json[]) ?? [];
  const officeViewer = roles.find((role) => role.app === 'hrm' && role.code === 'office_viewer');
  const officeAdmin = roles.find((role) => role.app === 'hrm' && role.code === 'office_admin');
  const employeeRole = roles.find((role) => role.app === 'hrm' && role.code === 'employee');
  const officeAccount = Number((await rows('SELECT account_id FROM hr_users WHERE id = ?', [officeHr.id]))[0]?.account_id);
  const asViewer = await admin.put(`/admin/accounts/${officeAccount}/roles/hrm`, { roleIds: [employeeRole?.id, officeViewer?.id] });
  must('an HR employee is given the office viewer role', asViewer.status === 200, asViewer.json);

  const officeWeb = await websiteSignIn(`ss.office.${tag}@example.test`, SEED_PASSWORD);
  const officeSession = await officeWeb.call('GET', '/admin/auth/session');
  const officeApps = ((officeSession.json.apps as Json[] | undefined) ?? []).map((app) => app.code);
  check('with no telecalling profile, the HR office pages are offered', officeWeb.status === 200 && officeApps.includes('hrm'), officeApps);
  check(
    'and open for reading, as their HR profile — but not for changing',
    (await officeWeb.call('GET', '/admin/hr/employees')).status === 200 &&
      (await officeWeb.call('POST', '/admin/hr/departments', { name: `SS Dept ${tag}` })).status === 403,
  );

  await admin.put(`/admin/accounts/${officeAccount}/roles/hrm`, { roleIds: [employeeRole?.id, officeAdmin?.id] });
  const deptMade = await officeWeb.call('POST', '/admin/hr/departments', { name: `SS Dept ${tag}` });
  const audit = (
    await rows("SELECT actor_id, account_id, actor_label FROM audit_logs WHERE action = 'hr_department_created' AND entity_id = ?", [
      Number(deptMade.json.department?.id),
    ])
  )[0];
  check(
    'given the admin role they change things, audited with their account and HR profile',
    deptMade.status === 201 &&
      Number(audit?.account_id) === officeAccount &&
      Number(audit?.actor_id) === officeHr.id &&
      String(audit?.actor_label).includes(`Orla Office ${tag}`),
    { deptMade: deptMade.json, audit },
  );
  await admin.put(`/admin/accounts/${officeAccount}/roles/hrm`, { roleIds: null });
}
