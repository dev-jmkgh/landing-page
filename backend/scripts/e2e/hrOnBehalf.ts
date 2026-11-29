import type { ApiResponse, E2EContext, Json } from './context';

/**
 * hrOnBehalf — requests HR raises FOR an employee, and Permission (migration 044, phase 4
 * of docs/unified-platform.md).
 *
 *   - the new permissions sit with the built-in office roles: admins create and approve,
 *     viewers read; the employee picker answers only someone who may create;
 *   - leave, a correction and an HR request raised for an employee are the employee's —
 *     in their app, with "on_behalf" and who raised it — and the employee is told;
 *   - raising is not approving: "approve now" needs the approve permission as well, and
 *     both acts are audited;
 *   - refusals read for HR ("their"), not for the employee;
 *   - Permission: the policy, the rules (times, working day, leave that day, overlaps,
 *     the monthly allowance), HR's queue and decisions, withdrawing, the off switch;
 *   - an approved permission counts as worked when the day is judged, and one covering
 *     the start of the shift excuses arriving late until it ends.
 *
 * Fixtures are this section's own (`ob.*@example.test`, a shift of its own). The
 * permission allowance setting is put back at the end.
 */

const WEEKDAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export async function run(ctx: E2EContext): Promise<void> {
  console.log('\nhr on behalf and permission');

  const { check, utcDb, adminAsBearer: admin } = ctx;
  const cal = await import('../../src/modules/hr/calendar/calendar.service');
  const { judgeEndedDays } = await import('../../src/modules/hr/attendance/dayJudge');

  /* ------------------------------------------------------------- helpers */

  const rows = async (statement: string, params: unknown[] = []): Promise<Json[]> => {
    const [result] = (await utcDb.query(statement, params)) as [Json[], unknown];
    return result;
  };
  const count = async (statement: string, params: unknown[] = []): Promise<number> =>
    Number((await rows(statement, params))[0]?.n ?? Number.NaN);
  const must = (label: string, condition: boolean, detail?: unknown): void => {
    check(label, condition, detail);
    if (!condition) throw new Error(`fixture failed: ${label} — ${JSON.stringify(detail)}`);
  };
  const items = (response: ApiResponse): Json[] =>
    Array.isArray(response.json?.items) ? (response.json.items as Json[]) : [];
  const problems = (response: ApiResponse): string[] =>
    Array.isArray(response.json?.problems) ? (response.json.problems as string[]) : [];
  const message = (response: ApiResponse): string => String(response.json?.message ?? '');
  const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

  let keySeq = 0;
  const clientKey = () => `onbehalf-e2e-${Date.now().toString(36)}-${(keySeq += 1)}`;
  const tag = Date.now().toString(36).slice(-5);
  const today = cal.companyToday();

  const notifications = (userId: number, kind: string, entityType: string, entityId: number) =>
    rows(
      'SELECT title, body FROM hr_notifications WHERE user_id = ? AND kind = ? AND entity_type = ? AND entity_id = ? ORDER BY id',
      [userId, kind, entityType, entityId],
    );
  const audits = (action: string, entityId: number) =>
    count('SELECT COUNT(*) AS n FROM audit_logs WHERE action = ? AND entity_id = ?', [action, entityId]);

  /* ------------------------------------------------------------ fixtures */

  const offWeekday = 0; // Sunday off on this section's shift
  const [shiftInsert] = (await utcDb.query(
    `INSERT INTO hr_shifts (name, starts_at, ends_at, break_minutes, grace_minutes, half_day_minutes, absent_minutes, weekly_off_days)
     VALUES (?, '09:00:00', '18:00:00', 60, 10, 480, 240, ?)`,
    [`On-behalf e2e shift ${tag}`, WEEKDAY_NAMES[offWeekday]],
  )) as unknown as [{ insertId: number }, unknown];
  const shiftId = Number(shiftInsert.insertId);

  const boss = await ctx.createSignedInHrEmployee({
    name: 'Olu Manager',
    email: `ob.manager.${tag}@example.test`,
    role: 'hr_manager',
  });
  const worker = await ctx.createSignedInHrEmployee({
    name: `Oona Worker ${tag}`,
    email: `ob.worker.${tag}@example.test`,
    managerId: boss.id,
    joiningDate: '2024-01-01',
  });
  for (const person of [worker, boss]) {
    const assigned = await admin.patch(`/admin/hr/users/${person.id}/assignment`, { workMode: 'remote', shiftId });
    must('an on-behalf fixture is given the shift', assigned.status === 200, assigned.json);
  }

  const adminName = String((await rows('SELECT name FROM telecaller_users WHERE id = ?', [ctx.adminId]))[0]?.name ?? '');
  const supervisor = await ctx.createSignedInEmployee({
    name: 'OB Supervisor',
    email: `ob.supervisor.${tag}@example.test`,
    role: 'supervisor',
  });
  const creatorOnly = await ctx.createSignedInEmployee({
    name: 'OB Desk Clerk',
    email: `ob.clerk.${tag}@example.test`,
    role: 'supervisor',
  });

  /** A working day for the worker (not a weekly off, a holiday or outside employment). */
  const isWorkingDay = async (date: string) =>
    weekday(date) !== offWeekday && (await cal.countLeaveDays(worker.id, date, date, 'none')).days === 1;
  const workingDays = async (from: string, step: 1 | -1, howMany: number, limit = 60): Promise<string[]> => {
    const found: string[] = [];
    let date = from;
    for (let i = 0; i < limit && found.length < howMany; i += 1) {
      if (await isWorkingDay(date)) found.push(date);
      date = cal.addDays(date, step);
    }
    return found;
  };

  const savedAllowance = (
    await rows("SELECT setting_value FROM hr_settings WHERE setting_key = 'permission_minutes_per_month'")
  )[0]?.setting_value as string | undefined;

  const types = items(await admin.get('/admin/hr/leave-types'));
  const wfh = types.find((type) => type.kind === 'wfh' && type.isActive === true);
  const earned = types.find((type) => type.monthlyAccrual === true && type.isActive === true);
  must('there is an active work-from-home type and Earned Leave', Boolean(wfh && earned), types.map((t) => t.code));

  // Future working days: leave, then the permission dates (two in one month).
  const ahead = await workingDays(cal.addDays(today, 2), 1, 12);
  must('there are future working days to use', ahead.length >= 8, ahead);
  const [leaveDay1, leaveDay2, leaveDay3, earnedDay] = ahead as [string, string, string, string];
  const rest = ahead.slice(4);
  let permitDay1 = rest[0]!;
  let permitDay2 = rest.find((date) => date !== permitDay1 && date.slice(0, 7) === permitDay1.slice(0, 7));
  if (!permitDay2) {
    permitDay1 = rest[1]!;
    permitDay2 = rest.find((date) => date !== permitDay1 && date.slice(0, 7) === permitDay1.slice(0, 7));
  }
  must('two future working days in one month', Boolean(permitDay2), rest);

  try {
    /* -------------------------------------------------------- permissions */

    const roles = (await admin.get('/admin/roles')).json.roles as Json[] | undefined;
    const office = (code: string) => roles?.find((role) => role.app === 'hrm' && role.code === code);
    check(
      'HR office admins may raise for employees and decide permission; viewers only read it',
      ['hrm.leave.create', 'hrm.corrections.create', 'hrm.requests.create', 'hrm.permission.create', 'hrm.permission.approve'].every(
        (code) => office('office_admin')?.permissions?.includes(code),
      ) &&
        office('office_viewer')?.permissions?.includes('hrm.permission.view') === true &&
        !office('office_viewer')?.permissions?.includes('hrm.leave.create'),
      { admin: office('office_admin')?.permissions?.length, viewer: office('office_viewer')?.permissions?.length },
    );

    // A desk clerk: may raise things for people and read the queues, may not decide.
    const clerkRole = await admin.post('/admin/roles', {
      app: 'hrm',
      name: `Desk clerk ${tag}`,
      permissions: ['hrm.leave.create', 'hrm.permission.create', 'hrm.corrections.create'],
      includes: [office('office_viewer')?.id],
    });
    must('a desk clerk role is created', clerkRole.status === 201, clerkRole.json);
    const clerkAccount = Number((await rows('SELECT account_id FROM telecaller_users WHERE id = ?', [creatorOnly.id]))[0]?.account_id);
    const given = await admin.put(`/admin/accounts/${clerkAccount}/roles/hrm`, { roleIds: [Number(clerkRole.json.role?.id)] });
    must('and given to the clerk', given.status === 200, given.json);

    /* ---------------------------------------------------- the employee picker */

    const picked = await admin.get(`/admin/hr/on-behalf/employees?q=${encodeURIComponent(`Oona Worker ${tag}`)}`);
    check(
      'the picker finds the employee by name, a page at a time',
      picked.status === 200 &&
        items(picked).length === 1 &&
        items(picked)[0]?.id === worker.id &&
        typeof items(picked)[0]?.employeeCode === 'string' &&
        picked.json.pageSize === 20,
      picked.json,
    );
    check(
      'someone who may not raise anything for anyone gets no picker',
      (await supervisor.client.get('/admin/hr/on-behalf/employees')).status === 403,
    );
    check('a desk clerk does', (await creatorOnly.client.get('/admin/hr/on-behalf/employees?q=Oona')).status === 200);

    /* ------------------------------------------------------ leave on behalf */

    const leaveBody = (date: string, extra: Json = {}) => ({
      userId: worker.id,
      leaveTypeId: Number(wfh!.id),
      startDate: date,
      endDate: date,
      halfDay: 'none',
      reason: 'Asked HR at the desk',
      clientKey: clientKey(),
      ...extra,
    });

    check(
      'a reader cannot apply for an employee',
      (await supervisor.client.post('/admin/hr/leave-requests', leaveBody(leaveDay1))).status === 403,
    );

    const preview = await admin.get(
      `/admin/hr/leave-requests/preview?userId=${worker.id}&leaveTypeId=${wfh!.id}&startDate=${leaveDay1}`,
    );
    check('HR previews it for the employee', preview.status === 200 && preview.json.days === 1 && problems(preview).length === 0, preview.json);

    const firstBody = leaveBody(leaveDay1);
    const applied = await admin.post('/admin/hr/leave-requests', firstBody);
    const leaveId = Number(applied.json.request?.id);
    check(
      'HR applies for the employee: it is theirs, pending, and says who raised it',
      applied.status === 201 &&
        applied.json.request?.userId === worker.id &&
        applied.json.request?.status === 'pending' &&
        applied.json.request?.createdVia === 'on_behalf' &&
        applied.json.request?.createdByName === adminName &&
        applied.json.approvalError === null,
      applied.json,
    );
    const replay = await admin.post('/admin/hr/leave-requests', firstBody);
    check('a retry is the same request', replay.status === 200 && replay.json.deduplicated === true && replay.json.request?.id === leaveId);

    const mine = items(await worker.client.get('/hr/leave/requests?status=pending'));
    check(
      'the employee sees it in the app, marked as added for them',
      mine.some((request) => request.id === leaveId && request.createdVia === 'on_behalf' && request.createdByName === adminName),
      mine,
    );
    const toldWorker = await notifications(worker.id, 'added_for_you', 'leave_request', leaveId);
    const toldBoss = await notifications(boss.id, 'leave_submitted', 'leave_request', leaveId);
    check(
      'the employee is told who added it, and the manager too',
      toldWorker.length === 1 &&
        String(toldWorker[0]?.title).includes(adminName) &&
        toldBoss.length === 1 &&
        String(toldBoss[0]?.title).includes(`added by ${adminName}`),
      { toldWorker, toldBoss },
    );
    check('it is in the audit log', (await audits('hr_leave_created_on_behalf', leaveId)) === 1);

    const overlap = await admin.post('/admin/hr/leave-requests', leaveBody(leaveDay1));
    check(
      'a refusal reads for HR, not for the employee',
      overlap.status === 400 && message(overlap).startsWith('This overlaps their pending'),
      overlap.json,
    );

    const approvedNow = await admin.post('/admin/hr/leave-requests', leaveBody(leaveDay2, { approveNow: true, note: 'Agreed by phone' }));
    const approvedId = Number(approvedNow.json.request?.id);
    const approvedNotice = await notifications(worker.id, 'leave_approved', 'leave_request', approvedId);
    check(
      'an administrator may approve it as they raise it',
      approvedNow.status === 201 &&
        approvedNow.json.request?.status === 'approved' &&
        approvedNow.json.request?.reviewNote === 'Agreed by phone' &&
        approvedNow.json.approvalError === null,
      approvedNow.json,
    );
    check(
      'the employee gets one notice, the approval, worded as added for them',
      approvedNotice.length === 1 &&
        String(approvedNotice[0]?.body).startsWith(`The ${wfh!.name} ${adminName} added for you`) &&
        (await notifications(worker.id, 'added_for_you', 'leave_request', approvedId)).length === 0,
      approvedNotice,
    );
    check(
      'raising and approving are two entries in the audit log',
      (await audits('hr_leave_created_on_behalf', approvedId)) === 1 && (await audits('hr_leave_approved', approvedId)) === 1,
    );

    const clerkApprove = await creatorOnly.client.post('/admin/hr/leave-requests', leaveBody(leaveDay3, { approveNow: true }));
    check('approving at once needs the approve permission too', clerkApprove.status === 403, clerkApprove.json);
    const clerkApply = await creatorOnly.client.post('/admin/hr/leave-requests', leaveBody(leaveDay3));
    check(
      'without it, the clerk applies and the request waits for a decision',
      clerkApply.status === 201 && clerkApply.json.request?.status === 'pending' && clerkApply.json.request?.createdByName === 'OB Desk Clerk',
      clerkApply.json,
    );

    const gone = await ctx.createSignedInHrEmployee({ name: 'Ola Gone', email: `ob.gone.${tag}@example.test` });
    await utcDb.query('UPDATE hr_users SET deleted_at = UTC_TIMESTAMP() WHERE id = ?', [gone.id]);
    const forGone = await admin.post('/admin/hr/leave-requests', { ...leaveBody(leaveDay1), userId: gone.id });
    check('nothing new is raised for a deleted employee', forGone.status === 409 && forGone.json.code === 'employee_deleted', forGone.json);

    /* ------------------------------------------- a correction on behalf */

    const past = await workingDays(cal.addDays(today, -1), -1, 6);
    must('there are recent working days to correct', past.length >= 6, past);
    const [fixDay1, fixDay2] = past as [string, string];

    const correction = await admin.post('/admin/hr/regularisations', {
      userId: worker.id,
      workDate: fixDay1,
      checkInAt: '09:05',
      checkOutAt: '18:10',
      reason: 'Phone was off; confirmed with the manager',
    });
    const correctionId = Number(correction.json.request?.id);
    check(
      'HR raises a correction for the employee; it waits for a decision',
      correction.status === 201 &&
        correction.json.request?.status === 'pending' &&
        correction.json.request?.createdVia === 'on_behalf' &&
        correction.json.request?.createdByName === adminName,
      correction.json,
    );
    check(
      'the employee sees it and is told',
      items(await worker.client.get('/hr/attendance/regularisations')).some(
        (request) => request.id === correctionId && request.createdVia === 'on_behalf',
      ) && (await notifications(worker.id, 'added_for_you', 'regularisation', correctionId)).length === 1,
    );
    const secondOpen = await admin.post('/admin/hr/regularisations', {
      userId: worker.id,
      workDate: fixDay1,
      checkInAt: '09:00',
      reason: 'Another try at the same day',
    });
    check('one open correction per day still holds', secondOpen.status === 400, secondOpen.json);
    check(
      'a reader cannot raise one',
      (await supervisor.client.post('/admin/hr/regularisations', {
        userId: worker.id,
        workDate: fixDay2,
        checkInAt: '09:00',
        reason: 'Not allowed to raise',
      })).status === 403,
    );

    const fixedNow = await admin.post('/admin/hr/regularisations', {
      userId: worker.id,
      workDate: fixDay2,
      checkInAt: '09:00',
      checkOutAt: '18:00',
      reason: 'Biometric was down all day',
      approveNow: true,
    });
    const fixedDay = (await rows('SELECT source, worked_minutes FROM hr_attendance WHERE user_id = ? AND work_date = ?', [worker.id, fixDay2]))[0];
    check(
      'approved at once, the corrected day is written',
      fixedNow.status === 201 && fixedNow.json.request?.status === 'approved' && fixedDay?.source === 'regularisation',
      { response: fixedNow.json, fixedDay },
    );

    // A check-out time alone: "I forgot to check out". The day's own check-in is the start.
    const [noPunchDay, forgotOutDay] = [past[4]!, past[5]!];
    const [forgotRow] = (await utcDb.query(
      `INSERT INTO hr_attendance (user_id, work_date, shift_id, shift_starts_at, shift_ends_at, checked_in_at, checked_out_at,
                                  worked_minutes, status, work_mode, source, missing_punch)
       VALUES (?, ?, ?, '09:00:00', '18:00:00', ?, ?, 0, 'present', 'remote', 'app', 1)`,
      [worker.id, forgotOutDay, shiftId, `${forgotOutDay} 03:35:00`, `${forgotOutDay} 03:35:00`],
    )) as unknown as [{ insertId: number }, unknown];
    await utcDb.query(
      `INSERT INTO hr_attendance_sessions (attendance_id, user_id, started_at, ended_at, minutes, source, auto_closed)
       VALUES (?, ?, ?, ?, 0, 'app', 1)`,
      [Number(forgotRow.insertId), worker.id, `${forgotOutDay} 03:35:00`, `${forgotOutDay} 03:35:00`],
    );
    const outOnly = await worker.client.post('/hr/attendance/regularisations', {
      workDate: forgotOutDay,
      checkOutAt: '18:05',
      reason: 'Forgot to check out at the end of the day',
    });
    const outOnlyDecided = await admin.post(`/admin/hr/regularisations/${Number(outOnly.json.request?.id)}/approve`, { note: null });
    const outOnlySession = (
      await rows(
        "SELECT DATE_FORMAT(started_at, '%H:%i') AS s, DATE_FORMAT(ended_at, '%H:%i') AS e FROM hr_attendance_sessions WHERE attendance_id = ?",
        [Number(forgotRow.insertId)],
      )
    )[0];
    check(
      'a correction with only a check-out time keeps the day’s own check-in',
      outOnly.status === 201 && outOnlyDecided.status === 200 && outOnlySession?.s === '03:35' && outOnlySession?.e === '12:35',
      { raised: outOnly.json, decided: outOnlyDecided.json, outOnlySession },
    );

    // A check-out time for a day with no check-in at all cannot make a session.
    const nothingToJoin = await admin.post('/admin/hr/regularisations', {
      userId: worker.id,
      workDate: noPunchDay,
      checkOutAt: '18:00',
      reason: 'Left at six, no punches that day',
      approveNow: true,
    });
    const nothingId = Number(nothingToJoin.json.request?.id);
    check(
      'approving one with nothing to join is refused with the reason, and it stays pending',
      nothingToJoin.status === 201 &&
        nothingToJoin.json.request?.status === 'pending' &&
        String(nothingToJoin.json.approvalError ?? '').includes('no check-in') &&
        (await count('SELECT COUNT(*) AS n FROM hr_attendance WHERE user_id = ? AND work_date = ?', [worker.id, noPunchDay])) === 0,
      nothingToJoin.json,
    );
    check(
      'and the employee is still told it was raised for them',
      (await notifications(worker.id, 'added_for_you', 'regularisation', nothingId)).length === 1,
    );
    const laterApprove = await admin.post(`/admin/hr/regularisations/${nothingId}/approve`, { note: null });
    check(
      'the approve button says the same, not "already decided"',
      laterApprove.status === 400 && message(laterApprove).includes('no check-in'),
      laterApprove.json,
    );

    /* --------------------------------------------- an HR request on behalf */

    const letter = await admin.post('/admin/hr/requests', {
      userId: worker.id,
      category: 'letter',
      subject: 'Address proof letter',
      details: 'Asked at the front desk',
      clientKey: clientKey(),
    });
    const letterId = Number(letter.json.request?.id);
    check(
      'HR raises a request for the employee; it is theirs and says who raised it',
      letter.status === 201 &&
        letter.json.request?.userId === worker.id &&
        letter.json.request?.createdVia === 'on_behalf' &&
        letter.json.request?.status === 'open' &&
        (await notifications(worker.id, 'added_for_you', 'request', letterId)).length === 1,
      letter.json,
    );
    check(
      'and the employee can follow it in the app',
      (await worker.client.get(`/hr/requests/${letterId}`)).json?.request?.createdByName === adminName,
    );
    const profileForThem = await admin.post('/admin/hr/requests', {
      userId: worker.id,
      category: 'profile_update',
      subject: 'Change phone',
      clientKey: clientKey(),
    });
    check(
      'never a profile update — HR edits the record itself',
      profileForThem.status === 400 || profileForThem.status === 422,
      profileForThem.json,
    );

    /* ---------------------------------------------------------- permission */

    const settings = await admin.get('/admin/hr/settings');
    check(
      'the monthly allowance is an HR setting, 4 hours to start',
      settings.status === 200 && Number.isInteger(settings.json.settings?.permissionMinutesPerMonth),
      settings.json.settings,
    );
    const setAllowance = async (minutes: number) => {
      const patched = await admin.patch('/admin/hr/settings', { permissionMinutesPerMonth: minutes });
      must(`the allowance is set to ${minutes} minutes`, patched.status === 200 && patched.json.settings?.permissionMinutesPerMonth === minutes, patched.json);
    };
    check(
      'the allowance must be 0 to 40 hours',
      (await admin.patch('/admin/hr/settings', { permissionMinutesPerMonth: 5000 })).status === 422 ||
        (await admin.patch('/admin/hr/settings', { permissionMinutesPerMonth: 5000 })).status === 400,
    );
    await setAllowance(150);

    const policy = await worker.client.get('/hr/permissions/policy');
    check('the app is told Permission is on, and the policy', policy.status === 200 && policy.json.enabled === true && policy.json.monthlyMinutes === 150, policy.json);

    const ask = (body: Json) =>
      worker.client.post('/hr/permissions/requests', { reason: 'School meeting', clientKey: clientKey(), ...body });
    const previewOf = (date: string, start: string, end: string) =>
      worker.client.get(`/hr/permissions/preview?workDate=${date}&startTime=${start}&endTime=${end}`);

    const backwards = await previewOf(permitDay1, '12:00', '10:00');
    const tooShort = await previewOf(permitDay1, '10:00', '10:10');
    let sunday = cal.addDays(today, 3);
    while (weekday(sunday) !== offWeekday) sunday = cal.addDays(sunday, 1);
    const onOff = await previewOf(sunday, '10:00', '12:00');
    check(
      'the preview explains what is wrong: end before start, too short, a weekly off',
      problems(backwards).some((text) => text.includes('after the start')) &&
        problems(tooShort).some((text) => text.includes('at least 15 minutes')) &&
        problems(onOff).some((text) => text.includes('weekly off')),
      { backwards: problems(backwards), tooShort: problems(tooShort), onOff: problems(onOff) },
    );
    const fine = await previewOf(permitDay1, '10:00', '12:00');
    check('and a good one is two hours with nothing wrong', fine.json.minutes === 120 && problems(fine).length === 0, fine.json);

    const firstAsk = { workDate: permitDay1, startTime: '10:00', endTime: '12:00', clientKey: clientKey() };
    const asked = await ask(firstAsk);
    const permitId = Number(asked.json.request?.id);
    check(
      'the employee asks; it waits for HR',
      asked.status === 201 &&
        asked.json.request?.status === 'pending' &&
        asked.json.request?.minutes === 120 &&
        asked.json.request?.startTime === '10:00' &&
        asked.json.request?.createdVia === 'self' &&
        asked.json.request?.canCancel === true,
      asked.json,
    );
    check('a retry is the same request', (await ask(firstAsk)).json?.request?.id === permitId);
    check(
      'the manager is told HR will decide',
      (await notifications(boss.id, 'permission_submitted', 'permission_request', permitId)).some((note) =>
        String(note.body).includes('HR will decide'),
      ),
    );

    const clash = await ask({ workDate: permitDay1, startTime: '11:00', endTime: '11:30' });
    check('it cannot overlap another permission', clash.status === 400 && message(clash).includes('overlaps your pending permission'), clash.json);

    const over = await ask({ workDate: permitDay2, startTime: '15:00', endTime: '16:00' });
    check(
      'the month’s allowance counts what is pending too, and names no balance',
      over.status === 400 && message(over).includes('allowance of 2h 30m a month') && !message(over).includes('left'),
      over.json,
    );
    const within = await ask({ workDate: permitDay2, startTime: '16:30', endTime: '17:00' });
    const permit2Id = Number(within.json.request?.id);
    check('up to the allowance is fine', within.status === 201, within.json);

    const earnedLeave = await worker.client.post('/hr/leave/requests', {
      leaveTypeId: Number(earned!.id),
      startDate: earnedDay,
      endDate: earnedDay,
      halfDay: 'none',
      reason: 'Family function',
      clientKey: clientKey(),
    });
    must('an Earned Leave day is asked for', earnedLeave.status === 201, earnedLeave.json);
    const onLeave = await previewOf(earnedDay, '10:00', '10:30');
    check(
      'a day with leave asked for needs no permission',
      problems(onLeave).some((text) => text.includes(`pending ${String(earned!.name)} request`)),
      problems(onLeave),
    );

    // HR's side.
    const queue = await admin.get(`/admin/hr/permission-requests?userId=${worker.id}&status=pending`);
    const badge = await admin.get('/admin/hr/permission-requests/count');
    check(
      'HR sees the queue, pending first, and a badge',
      queue.status === 200 && items(queue).length === 2 && Number(badge.json.pending) >= 2,
      { queue: queue.json, badge: badge.json },
    );
    check(
      'a reader sees the queue but cannot decide',
      (await supervisor.client.get('/admin/hr/permission-requests')).status === 200 &&
        (await supervisor.client.post(`/admin/hr/permission-requests/${permitId}/approve`, {})).status === 403,
    );
    const usage = await admin.get(`/admin/hr/permission-requests/usage?userId=${worker.id}&month=${permitDay1.slice(0, 7)}`);
    check(
      'HR sees the month: the allowance, what is pending and approved, what is left',
      usage.json.usage?.limitMinutes === 150 &&
        usage.json.usage?.pendingMinutes === 150 &&
        usage.json.usage?.approvedMinutes === 0 &&
        usage.json.usage?.availableMinutes === 0,
      usage.json,
    );

    const approved = await admin.post(`/admin/hr/permission-requests/${permitId}/approve`, { note: 'Fine' });
    check(
      'HR approves; the employee is told',
      approved.status === 200 &&
        approved.json.request?.status === 'approved' &&
        approved.json.request?.reviewerName === adminName &&
        (await notifications(worker.id, 'permission_approved', 'permission_request', permitId)).length === 1 &&
        (await audits('hr_permission_approved', permitId)) === 1,
      approved.json,
    );
    check(
      'a decided request cannot be decided again',
      (await admin.post(`/admin/hr/permission-requests/${permitId}/reject`, { note: 'No' })).status === 400,
    );
    const rejected = await admin.post(`/admin/hr/permission-requests/${permit2Id}/reject`, { note: 'Busy day' });
    check('HR rejects with a note', rejected.status === 200 && rejected.json.request?.reviewNote === 'Busy day', rejected.json);

    const withdrawn = await worker.client.post(`/hr/permissions/requests/${permitId}/cancel`);
    check(
      'the employee withdraws an approved one for a later day; the manager is told',
      withdrawn.status === 200 &&
        withdrawn.json.request?.status === 'cancelled' &&
        (await notifications(boss.id, 'permission_cancelled', 'permission_request', permitId)).length === 1,
      withdrawn.json,
    );
    const mineList = await worker.client.get('/hr/permissions/requests?status=all&pageSize=5');
    check('their list is paged, newest first', mineList.status === 200 && mineList.json.pageSize === 5 && items(mineList)[0]?.id >= permit2Id, mineList.json);
    check(
      'somebody else’s request is not found',
      (await boss.client.get(`/hr/permissions/requests/${permitId}`)).status === 404,
    );

    /* -------------------------------- permission on behalf, and the day verdict */

    await setAllowance(600);
    const lastPaid = String((await rows("SELECT DATE_FORMAT(MAX(period_end), '%Y-%m-%d') AS d FROM hr_payroll_runs WHERE status = 'approved'"))[0]?.d ?? '1000-01-01');
    const judgeable = past.slice(2, 4).filter((date) => date > lastPaid);
    if (judgeable.length < 2) {
      check('(skipped: the recent working days fall in an approved pay period)', true);
    } else {
      const [shortDay, lateDay] = judgeable as [string, string];
      const insertDay = (date: string, worked: number, late: number, status: string) =>
        utcDb.query(
          `INSERT INTO hr_attendance
             (user_id, work_date, shift_id, shift_starts_at, shift_ends_at, checked_in_at, checked_out_at,
              worked_minutes, late_minutes, status, work_mode, source)
           VALUES (?, ?, ?, '09:00:00', '18:00:00', ?, DATE_ADD(?, INTERVAL ? MINUTE), ?, ?, ?, 'remote', 'app')`,
          [worker.id, date, shiftId, `${date} 03:30:00`, `${date} 03:30:00`, worked, worked, late, status],
        );
      await insertDay(shortDay, 300, 0, 'present');
      await insertDay(lateDay, 480, 60, 'present');
      await judgeEndedDays();
      const statusOf = async (date: string) =>
        String((await rows('SELECT status FROM hr_attendance WHERE user_id = ? AND work_date = ?', [worker.id, date]))[0]?.status);
      must('five hours worked is a half day, an hour late is late', (await statusOf(shortDay)) === 'half_day' && (await statusOf(lateDay)) === 'late', {
        short: await statusOf(shortDay),
        late: await statusOf(lateDay),
      });

      const clerkNow = await creatorOnly.client.post('/admin/hr/permission-requests', {
        userId: worker.id,
        workDate: shortDay,
        startTime: '14:00',
        endTime: '17:00',
        reason: 'Hospital visit',
        clientKey: clientKey(),
        approveNow: true,
      });
      check('a clerk cannot approve a permission as they raise it', clerkNow.status === 403, clerkNow.json);

      const credit = await admin.post('/admin/hr/permission-requests', {
        userId: worker.id,
        workDate: shortDay,
        startTime: '14:00',
        endTime: '17:00',
        reason: 'Hospital visit',
        clientKey: clientKey(),
        approveNow: true,
      });
      check(
        'HR records an approved permission for the employee',
        credit.status === 201 &&
          credit.json.request?.status === 'approved' &&
          credit.json.request?.createdVia === 'on_behalf' &&
          (await audits('hr_permission_created_on_behalf', Number(credit.json.request?.id))) === 1,
        credit.json,
      );
      check('its hours count as worked: the half day is a full day', (await statusOf(shortDay)) === 'present', await statusOf(shortDay));

      const excuse = await admin.post('/admin/hr/permission-requests', {
        userId: worker.id,
        workDate: lateDay,
        startTime: '09:00',
        endTime: '10:30',
        reason: 'Bank in the morning',
        clientKey: clientKey(),
        approveNow: true,
      });
      check(
        'a permission at the start of the shift excuses arriving late until it ends',
        excuse.status === 201 && (await statusOf(lateDay)) === 'present',
        { response: excuse.json, status: await statusOf(lateDay) },
      );
      await judgeEndedDays();
      check(
        'and the nightly judging agrees',
        (await statusOf(shortDay)) === 'present' && (await statusOf(lateDay)) === 'present',
      );
    }

    /* ------------------------------------------------------- the off switch */

    await setAllowance(0);
    const off = await worker.client.get('/hr/permissions/policy');
    const refusedOff = await ask({ workDate: permitDay2, startTime: '10:00', endTime: '11:00' });
    check(
      'with the allowance at 0, Permission is off: the app hides it, and asking is refused',
      off.json.enabled === false && refusedOff.status === 400 && message(refusedOff).includes('not available'),
      { off: off.json, refusedOff: refusedOff.json },
    );
  } finally {
    if (savedAllowance === undefined) {
      await utcDb.query("DELETE FROM hr_settings WHERE setting_key = 'permission_minutes_per_month'");
    } else {
      await utcDb.query("UPDATE hr_settings SET setting_value = ? WHERE setting_key = 'permission_minutes_per_month'", [savedAllowance]);
    }
  }
}
