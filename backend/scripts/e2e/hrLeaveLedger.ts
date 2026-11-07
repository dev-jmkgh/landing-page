import type { ApiResponse, E2EContext, Json } from './context';

/**
 * hrLeaveLedger — Earned Leave (migration 039): the monthly credit and who it skips, the
 * ledger and its running balance, admin adjustments, approval with a paid / loss-of-pay
 * split or changed dates, the days given back on cancelling, payroll's view of the unpaid
 * days, the Earned Leave type's guards, and the employment dates the credit reads.
 *
 * The credited month is the last calendar month, filled with attendance rows written
 * straight in (punching on a past date is not something the app can do). Every person is
 * this section's own; the credit run is restricted to them, except for the one check of
 * the scheduler's once-a-month job.
 */
export async function run(ctx: E2EContext): Promise<void> {
  console.log('\nhr earned leave ledger');

  const { check, utcDb, adminAsBearer: admin } = ctx;
  const cal = await import('../../src/modules/hr/calendar/calendar.service');
  const earned = await import('../../src/modules/hr/leave/earnedLeave.service');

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
  const isSunday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay() === 0;

  let keySeq = 0;
  const clientKey = () => `ledger-e2e-${Date.now().toString(36)}-${(keySeq += 1)}`;
  const tag = Date.now().toString(36).slice(-5);

  const today = cal.companyToday();
  const period = earned.previousPeriod(today);
  const month = cal.monthBounds(period);
  const monthDates = cal.eachDate(month.start, month.end);
  const monthWorking = monthDates.filter((date) => !isSunday(date));
  const mid = `${period}-15`;

  /* ------------------------------------------------------------ fixtures */

  const [shiftInsert] = (await utcDb.query(
    `INSERT INTO hr_shifts (name, starts_at, ends_at, break_minutes, grace_minutes, half_day_minutes, absent_minutes, weekly_off_days)
     VALUES (?, '09:00:00', '18:00:00', 60, 10, 240, 0, 'sun')`,
    [`Ledger e2e shift ${tag}`],
  )) as unknown as [{ insertId: number }, unknown];
  const shiftId = Number(shiftInsert.insertId);

  const person = (name: string, extra: { managerId?: number; joiningDate?: string } = {}) =>
    ctx.createSignedInHrEmployee({
      name,
      email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}.${tag}@example.test`,
      joiningDate: extra.joiningDate ?? '2024-01-01',
      managerId: extra.managerId ?? null,
    });

  const manager = await ctx.createSignedInHrEmployee({
    name: 'Mala Manager',
    email: `mala.manager.${tag}@example.test`,
    role: 'hr_manager',
  });
  const clean = await person('Esha Clean', { managerId: manager.id });
  const probation = await person('Pavan Probation');
  const lateConfirm = await person('Lata Confirmed Midmonth');
  const notice = await person('Nikhil Notice');
  const noticeLater = await person('Neha Notice Later');
  const absentOnce = await person('Arjun Absent Once');
  const joinedMid = await person('Jaya Joined Midmonth', { joiningDate: `${period}-10` });
  const elUnpaid = await person('Uma Unpaid Leave');
  const elPaid = await person('Paru Paid Leave');
  const everyone = [clean, probation, lateConfirm, notice, noticeLater, absentOnce, joinedMid, elUnpaid, elPaid];
  const ids = everyone.map((entry) => entry.id);

  await utcDb.query(`UPDATE hr_users SET shift_id = ?, work_mode = 'remote' WHERE id IN (${ids.join(',')})`, [shiftId]);
  const setStatus = (id: number, status: string, confirmedOn: string | null, noticeFrom: string | null) =>
    utcDb.query('UPDATE hr_users SET employment_status = ?, confirmed_on = ?, notice_from = ? WHERE id = ?', [
      status,
      confirmedOn,
      noticeFrom,
      id,
    ]);
  await setStatus(probation.id, 'probation', null, null);
  await setStatus(lateConfirm.id, 'active', mid, null);
  await setStatus(notice.id, 'notice_period', '2024-06-01', `${period}-20`);
  await setStatus(noticeLater.id, 'notice_period', '2024-06-01', `${today.slice(0, 7)}-01`);

  const types = await clean.client.get('/hr/leave/types');
  const el = items(types).find((type) => type.monthlyAccrual === true);
  must('the migration marks Earned Leave as the monthly-accrual type', el !== undefined, items(types));
  const elId = Number(el!.id);
  check(
    'Earned Leave is paid leave in whole days with no annual quota',
    el!.code === 'EL' && el!.kind === 'leave' && el!.isPaid === true && el!.allowHalfDay === false && el!.annualQuota === null,
    el,
  );
  check(
    'and Casual, Sick and Unpaid leave are switched off',
    !items(types).some((type) => ['CL', 'SL', 'LWP'].includes(String(type.code))) &&
      items(types).some((type) => type.code === 'WFH') &&
      items(types).some((type) => type.isCompOff === true),
    items(types).map((type) => type.code),
  );

  // A full month of attendance for everybody, less the gaps each case needs. The gaps fall
  // on days that are not holidays (another section may have added one to that month), so
  // a missing day really is a working day missed.
  const monthHolidays = new Set(
    (await cal.holidaysBetween(month.start, month.end)).filter((day) => !day.isOptional).map((day) => day.date),
  );
  const plainWorking = monthWorking.filter((date) => !monthHolidays.has(date));
  const absentDay = plainWorking[3]!;
  const unpaidDay = plainWorking[5]!;
  const attendanceRow = (userId: number, date: string) => [
    userId,
    date,
    shiftId,
    `${date} 03:30:00`,
    `${date} 11:30:00`,
    480,
    'present',
    'remote',
    'app',
  ];
  const values: unknown[][] = [];
  for (const entry of everyone) {
    for (const date of monthWorking) {
      if (entry === absentOnce && date === absentDay) continue; // one day absent
      if (entry === joinedMid && date < `${period}-10`) continue; // not yet employed
      if ((entry === elUnpaid || entry === elPaid) && date === unpaidDay) continue; // on leave
      values.push(attendanceRow(entry.id, date));
    }
  }
  await utcDb.query(
    `INSERT INTO hr_attendance
       (user_id, work_date, shift_id, checked_in_at, checked_out_at, worked_minutes, status, work_mode, source)
     VALUES ?`,
    [values],
  );

  // The two leave days: one Earned Leave day paid from the balance, one approved past it.
  for (const [entry, paid] of [
    [elPaid, true],
    [elUnpaid, false],
  ] as const) {
    await utcDb.query(
      `INSERT INTO hr_leave_requests
         (user_id, leave_type_id, start_date, end_date, half_day, days, paid_days, unpaid_days, unpaid_from,
          reason, status, reviewer_type, reviewer_name, reviewed_at)
       VALUES (?, ?, ?, ?, 'none', 1, ?, ?, ?, 'Ledger e2e fixture', 'approved', 'admin', 'e2e', UTC_TIMESTAMP())`,
      [entry.id, elId, unpaidDay, unpaidDay, paid ? 1 : 0, paid ? 0 : 1, paid ? null : unpaidDay],
    );
  }

  /* ------------------------------------------------------- the monthly credit */

  const outcome = await earned.creditMonth(period, { userIds: ids });
  check(
    'a month is credited to the confirmed with no loss of pay, and to notice that began after it',
    outcome.considered === everyone.length && outcome.credited === 3 && outcome.alreadyCredited === 0,
    outcome,
  );
  check(
    'probation, a mid-month confirmation, notice within the month, a part month and loss of pay are skipped',
    outcome.skipped.probation === 1 &&
      outcome.skipped.not_confirmed === 1 &&
      outcome.skipped.notice === 1 &&
      outcome.skipped.part_month === 1 &&
      outcome.skipped.loss_of_pay === 2,
    outcome.skipped,
  );
  const credited = await rows(
    `SELECT user_id, DATE_FORMAT(entry_date, '%Y-%m-%d') AS entry_date, days, period, note
       FROM hr_leave_ledger WHERE entry_kind = 'credit' AND period = ? AND user_id IN (${ids.join(',')})
      ORDER BY user_id`,
    [period],
  );
  check(
    'each credit is 1 day, dated the 1st of the next month, for the month earned',
    credited.map((entry) => Number(entry.user_id)).join(',') === [clean.id, noticeLater.id, elPaid.id].sort((a, b) => a - b).join(',') &&
      credited.every(
        (entry) =>
          Number(entry.days) === 1 &&
          entry.entry_date === cal.addDays(month.end, 1) &&
          String(entry.note).startsWith('Earned for '),
      ),
    credited,
  );
  check(
    'Earned Leave approved past the balance costs the month; Earned Leave paid from it does not',
    credited.some((entry) => Number(entry.user_id) === elPaid.id) &&
      !credited.some((entry) => Number(entry.user_id) === elUnpaid.id),
    credited,
  );

  const rerun = await earned.creditMonth(period, { userIds: ids });
  check(
    'running the month again credits nobody twice',
    rerun.credited === 0 && rerun.alreadyCredited === 3 &&
      (await count(
        `SELECT COUNT(*) AS n FROM hr_leave_ledger WHERE entry_kind = 'credit' AND period = ? AND user_id IN (${ids.join(',')})`,
        [period],
      )) === 3,
    rerun,
  );

  let unfinished: unknown = null;
  try {
    await earned.creditMonth(today.slice(0, 7), { userIds: ids });
  } catch (error) {
    unfinished = error;
  }
  check('a month that has not ended cannot be credited', unfinished instanceof Error, String(unfinished));

  /* -------------------------------------- the scheduler's once-a-month job */

  const savedRun = (await rows('SELECT period, ran_at, credited, skipped FROM hr_leave_credit_runs WHERE period = ?', [period]))[0];
  await utcDb.query('DELETE FROM hr_leave_credit_runs WHERE period = ?', [period]);
  const firstOfMonth = await earned.creditLastMonthOnce();
  const secondOfMonth = await earned.creditLastMonthOnce();
  check(
    "the scheduler credits last month on the month's first tick and records it, then leaves it alone",
    firstOfMonth !== null &&
      firstOfMonth.period === period &&
      secondOfMonth === null &&
      (await count('SELECT COUNT(*) AS n FROM hr_leave_credit_runs WHERE period = ?', [period])) === 1,
    { firstOfMonth, secondOfMonth },
  );
  check(
    'and its rerun of a month already credited adds nothing for these people',
    (await count(
      `SELECT COUNT(*) AS n FROM hr_leave_ledger WHERE entry_kind = 'credit' AND period = ? AND user_id IN (${ids.join(',')})`,
      [period],
    )) === 3,
  );
  if (!savedRun) console.log('  (no earlier credit run was recorded for last month in this database)');

  /* ------------------------------------------------- who sees the balance */

  const adminBalances = async (userId: number) =>
    items(await admin.get(`/admin/hr/leave-allocations?userId=${userId}&year=${today.slice(0, 4)}`));
  const elBalance = async (userId: number) => (await adminBalances(userId)).find((entry) => entry.leaveType?.id === elId);

  const afterCredit = await elBalance(clean.id);
  check(
    'the admin sees the Earned Leave balance: credited, used and available',
    afterCredit?.tracked === true && afterCredit?.entitled === 1 && afterCredit?.used === 0 && afterCredit?.available === 1,
    afterCredit,
  );
  const ownBalances = await clean.client.get('/hr/leave/balances');
  check('the employee is shown none of it', items(ownBalances).length === 0, ownBalances.json);
  const ownLedger = await clean.client.get(`/admin/hr/leave-ledger?userId=${clean.id}`);
  check('nor can the employee read the ledger', ownLedger.status === 401 || ownLedger.status === 403, ownLedger.status);

  /* ------------------------------------------------------- adjustments */

  const adjust = (body: Json) => admin.post('/admin/hr/leave-ledger/adjustments', { userId: clean.id, ...body });
  const zero = await adjust({ days: 0, note: 'Nothing' });
  const quarter = await adjust({ days: 0.25, note: 'A quarter day' });
  const noNote = await adjust({ days: 2 });
  const future = await adjust({ days: 2, note: 'From the future', entryDate: cal.addDays(today, 3) });
  check(
    'an adjustment is a non-zero number of whole or half days, with a reason, not dated ahead',
    zero.status === 422 && quarter.status === 422 && noNote.status === 422 && future.status === 400,
    [zero.json, quarter.json, noNote.json, future.json],
  );
  const opening = await adjust({ days: 2, note: 'Opening balance carried over' });
  check('an admin adds an opening balance', opening.status === 201 && opening.json.balance === 3, opening.json);
  check(
    'and it is audited with the balance before and after',
    (await count(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'hr_leave_ledger_adjusted' AND entity_id = ? AND summary LIKE '%1 → 3%'",
      [clean.id],
    )) === 1,
  );

  /* ------------------------------------------- applying past the balance */

  // A working week at least a week out, in one year, with at least four working days.
  let weekStart = cal.addDays(today, 7);
  while (new Date(`${weekStart}T00:00:00Z`).getUTCDay() !== 1) weekStart = cal.addDays(weekStart, 1);
  let working: string[] = [];
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const weekEnd = cal.addDays(weekStart, 4);
    if (weekStart.slice(0, 4) === weekEnd.slice(0, 4)) {
      working = (await cal.leaveWorkingDates(clean.id, weekStart, weekEnd)).workingDates;
      if (working.length >= 4) break;
    }
    weekStart = cal.addDays(weekStart, 7);
  }
  must('a working week to apply for', working.length >= 4, working);
  const weekEnd = working[working.length - 1]!;

  const preview = await clean.client.get(`/hr/leave/preview?leaveTypeId=${elId}&startDate=${working[0]}&endDate=${weekEnd}`);
  check(
    'an application past the balance is not refused, and the employee sees no balance',
    preview.status === 200 && preview.json.days === working.length && preview.json.balanceAfter === null && problems(preview).length === 0,
    preview.json,
  );
  const applied = await clean.client.post('/hr/leave/requests', {
    leaveTypeId: elId,
    startDate: working[0],
    endDate: weekEnd,
    reason: 'Family wedding out of town',
    clientKey: clientKey(),
  });
  must('the employee applies for Earned Leave', applied.status === 201, applied.json);
  const requestId = Number(applied.json.request?.id);
  check(
    'the manager is told, for planning: HR decides',
    (await count(
      "SELECT COUNT(*) AS n FROM hr_notifications WHERE user_id = ? AND kind = 'leave_submitted' AND entity_id = ? AND body LIKE '%HR will decide%'",
      [manager.id, requestId],
    )) === 1,
  );
  const managerApproves = await manager.client.post(`/hr/team/leave-requests/${requestId}/approve`, {});
  check('the manager cannot approve it', managerApproves.status === 403, managerApproves.json);
  const teamLeave = await manager.client.get('/hr/team/leave-requests?status=pending&scope=leave');
  const teamDecidable = await manager.client.get('/hr/team/leave-requests?status=pending&scope=decidable');
  check(
    "the manager sees it among the team's leave, not among what waits for their decision",
    items(teamLeave).some((entry) => entry.id === requestId) &&
      !items(teamDecidable).some((entry) => entry.id === requestId),
    { leave: items(teamLeave).map((entry) => entry.id), decidable: items(teamDecidable).map((entry) => entry.id) },
  );
  const teamCount = await manager.client.get('/hr/team/approvals/count');
  check("and it is not counted as waiting for the manager", teamCount.json.leave === 0, teamCount.json);
  const balanceWithPending = await elBalance(clean.id);
  check(
    'the admin balance shows it pending without holding the balance',
    balanceWithPending?.pending === working.length && balanceWithPending?.available === 3,
    balanceWithPending,
  );

  /* ----------------------------------------------- the approval preview */

  const asIs = await admin.get(`/admin/hr/leave-requests/${requestId}/approval-preview`);
  check(
    'approving as asked pays what the balance covers and the rest is loss of pay',
    asIs.status === 200 &&
      asIs.json.balance === 3 &&
      asIs.json.days === working.length &&
      asIs.json.paidDays === 3 &&
      asIs.json.unpaidDays === working.length - 3 &&
      asIs.json.maxPaidDays === 3 &&
      problems(asIs).length === 0,
    asIs.json,
  );
  const tooMuch = await admin.get(`/admin/hr/leave-requests/${requestId}/approval-preview?paidDays=4`);
  check(
    'paying more than the balance is a problem the preview names',
    problems(tooMuch).some((problem) => problem.includes('at most 3 days can be paid')),
    tooMuch.json,
  );
  const overpaid = await admin.post(`/admin/hr/leave-requests/${requestId}/approve`, { paidDays: 4 });
  check('and the approval refuses it', overpaid.status === 400, overpaid.json);
  const backwards = await admin.post(`/admin/hr/leave-requests/${requestId}/approve`, {
    startDate: weekEnd,
    endDate: working[0],
  });
  check('changed dates must run forwards', backwards.status === 400, backwards.json);
  const oneEnd = await admin.post(`/admin/hr/leave-requests/${requestId}/approve`, { startDate: working[0] });
  check('and come as a pair', oneEnd.status === 422, oneEnd.json);

  /* ------------------------------- approving part of it, partly paid */

  const shortened = working[3]!;
  const approved = await admin.post(`/admin/hr/leave-requests/${requestId}/approve`, {
    startDate: working[0],
    endDate: shortened,
    paidDays: 2,
    note: 'Four days approved',
  });
  check(
    'an admin approves fewer days than asked, two of them paid',
    approved.status === 200 &&
      approved.json.request?.status === 'approved' &&
      approved.json.request?.endDate === shortened &&
      approved.json.request?.days === 4 &&
      approved.json.request?.paidDays === 2 &&
      approved.json.request?.unpaidDays === 2 &&
      approved.json.request?.unpaidFrom === working[2],
    approved.json,
  );
  check(
    'the request keeps what the employee asked for',
    approved.json.request?.requested?.startDate === working[0] &&
      approved.json.request?.requested?.endDate === weekEnd &&
      approved.json.request?.requested?.days === working.length,
    approved.json.request?.requested,
  );
  check(
    'the employee is told the dates approved and the days unpaid',
    (await count(
      "SELECT COUNT(*) AS n FROM hr_notifications WHERE user_id = ? AND kind = 'leave_approved' AND entity_id = ? AND body LIKE '%unpaid (loss of pay)%'",
      [clean.id, requestId],
    )) === 1,
  );
  check(
    'and the audit says what changed',
    (await count(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'hr_leave_approved' AND entity_id = ? AND summary LIKE '%changed from%' AND summary LIKE '%2 days unpaid%'",
      [requestId],
    )) === 1,
  );

  const days = await cal.calendarFor(clean.id, working[0]!, shortened);
  const split = (date: string) => cal.payrollSplit(days.find((day) => day.date === date)!, null);
  check(
    'payroll pays the first days and counts the rest as loss of pay',
    split(working[0]!).paidLeave === 1 &&
      split(working[1]!).paidLeave === 1 &&
      split(working[2]!).unpaidLeave === 1 &&
      split(shortened).unpaidLeave === 1,
    days.map((day) => ({ date: day.date, leave: day.leave })),
  );

  /* ---------------------------------------------------------- the ledger */

  const ledger = await admin.get(`/admin/hr/leave-ledger?userId=${clean.id}`);
  const lines = items(ledger);
  check(
    'the ledger lists the debit, the adjustment and the credit, newest first, with the balance after each',
    ledger.status === 200 &&
      ledger.json.balance === 1 &&
      ledger.json.total === 3 &&
      lines[0]?.kind === 'debit' && lines[0]?.days === -2 && lines[0]?.balanceAfter === 1 && lines[0]?.leaveRequestId === requestId &&
      lines[1]?.kind === 'adjustment' && lines[1]?.days === 2 && lines[1]?.balanceAfter === 3 &&
      lines[2]?.kind === 'credit' && lines[2]?.days === 1 && lines[2]?.balanceAfter === 1 && lines[2]?.period === period,
    ledger.json,
  );
  const second = await admin.get(`/admin/hr/leave-ledger?userId=${clean.id}&page=2&pageSize=1`);
  check(
    'a later page carries the running balance across the pages before it',
    items(second).length === 1 && items(second)[0]?.kind === 'adjustment' && items(second)[0]?.balanceAfter === 3,
    second.json,
  );
  const nobody = await admin.get('/admin/hr/leave-ledger?userId=99999999');
  check('the ledger of nobody is a 404', nobody.status === 404, nobody.json);
  const used = await elBalance(clean.id);
  check('the balance shows the paid days used', used?.used === 2 && used?.available === 1, used);

  /* ------------------------------------------ cancelling gives the days back */

  const cancelled = await clean.client.post(`/hr/leave/requests/${requestId}/cancel`, {});
  check('the employee cancels the approved leave before it starts', cancelled.status === 200, cancelled.json);
  const again = await clean.client.post(`/hr/leave/requests/${requestId}/cancel`, {});
  check('a second cancel is refused', again.status === 400, again.json);
  check(
    'the paid days go back to the balance, once',
    (await count(
      "SELECT COUNT(*) AS n FROM hr_leave_ledger WHERE leave_request_id = ? AND entry_kind = 'reversal' AND days = 2",
      [requestId],
    )) === 1 && (await elBalance(clean.id))?.available === 3,
  );

  /* ------------------------------------------- all of it unpaid, and other types */

  const laterWeek = cal.addDays(weekStart, 14);
  const [single, wfhDay] = (await cal.leaveWorkingDates(clean.id, laterWeek, cal.addDays(laterWeek, 4))).workingDates;
  if (single && wfhDay) {
    const unpaidOnly = await clean.client.post('/hr/leave/requests', {
      leaveTypeId: elId,
      startDate: single,
      endDate: single,
      reason: 'One more day',
      clientKey: clientKey(),
    });
    const unpaidId = Number(unpaidOnly.json.request?.id);
    const allUnpaid = await admin.post(`/admin/hr/leave-requests/${unpaidId}/approve`, { paidDays: 0 });
    check(
      'an admin may approve Earned Leave entirely unpaid, which takes nothing from the balance',
      allUnpaid.status === 200 &&
        allUnpaid.json.request?.paidDays === 0 &&
        allUnpaid.json.request?.unpaidDays === 1 &&
        allUnpaid.json.request?.unpaidFrom === single &&
        (await count('SELECT COUNT(*) AS n FROM hr_leave_ledger WHERE leave_request_id = ?', [unpaidId])) === 0 &&
        (await elBalance(clean.id))?.available === 3,
      allUnpaid.json,
    );

    const wfhId = Number(items(types).find((type) => type.code === 'WFH')?.id ?? 0);
    const wfh = await clean.client.post('/hr/leave/requests', {
      leaveTypeId: wfhId,
      startDate: wfhDay,
      endDate: wfhDay,
      reason: 'Working from home',
      clientKey: clientKey(),
    });
    must('a work-from-home request to approve', wfh.status === 201, wfh.json);
    const paidWfh = await admin.post(`/admin/hr/leave-requests/${Number(wfh.json.request?.id)}/approve`, { paidDays: 1 });
    check('only Earned Leave is split into paid and unpaid days', paidWfh.status === 400, paidWfh.json);
  } else {
    console.log('  (no two working days in the later week: the unpaid-only and type checks are skipped)');
  }

  /* ---------------------------------------------- the type's guards */

  const allocation = await admin.put('/admin/hr/leave-allocations', {
    userId: clean.id,
    leaveTypeId: elId,
    year: Number(today.slice(0, 4)),
    days: 12,
  });
  check('Earned Leave cannot be given a yearly allocation', allocation.status === 400, allocation.json);
  for (const [label, patch] of [
    ['an annual quota', { annualQuota: 12 }],
    ['half days', { allowHalfDay: true }],
    ['unpaid', { isPaid: false }],
    ['another kind', { kind: 'wfh' }],
  ] as const) {
    const refused = await admin.patch(`/admin/hr/leave-types/${elId}`, patch);
    check(`Earned Leave cannot be made ${label}`, refused.status === 400, refused.json);
  }

  /* --------------------------------- the dates a status change implies */

  const edit = (id: number, body: Json) => admin.patch(`/admin/hr/employees/${id}`, body);
  const confirmed = await edit(probation.id, { employmentStatus: 'active' });
  check(
    'confirming somebody records today as their confirmation date',
    confirmed.status === 200 && confirmed.json.employee?.confirmedOn === today,
    confirmed.json.employee,
  );
  const onNotice = await edit(probation.id, { employmentStatus: 'notice_period' });
  check(
    'putting them on notice records today as its start',
    onNotice.status === 200 && onNotice.json.employee?.noticeFrom === today && onNotice.json.employee?.confirmedOn === today,
    onNotice.json.employee,
  );
  const withdrawn = await edit(probation.id, { employmentStatus: 'active' });
  check(
    'withdrawing the notice clears it',
    withdrawn.status === 200 && withdrawn.json.employee?.noticeFrom === null,
    withdrawn.json.employee,
  );
  const typed = await edit(lateConfirm.id, { confirmedOn: month.start });
  check('a confirmation date can be set by hand', typed.status === 200 && typed.json.employee?.confirmedOn === month.start, typed.json);
  const beforeJoining = await edit(lateConfirm.id, { confirmedOn: '2023-01-01' });
  check(
    'but not before the joining date',
    beforeJoining.status === 400 && typeof beforeJoining.json.errors?.confirmedOn === 'string',
    beforeJoining.json,
  );
}
