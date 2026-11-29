import type { ApiResponse, E2EContext, Json } from './context';

/**
 * hrWorkflows — the reporting hierarchy and approval workflows (migration 045, phases 5
 * and 6 of docs/unified-platform.md).
 *
 *   hierarchy  department heads, the org tree a level at a time, a reporting chain,
 *              stand-ins (refusals, overlap, ending one), and an approver naming their own;
 *   defaults   five default workflows, one per type, that cannot lose their catch-all role;
 *   inbox      the manager's task, from the HR app; the request's history for its owner;
 *   stages     a two-stage workflow chosen by a condition: the first approval moves it on,
 *              the first approver cannot act again, the second decides it;
 *   'all'      a group stage every member must approve; editing bumps the version and a
 *              request already in flight keeps the version it started with;
 *   override   HR deciding outside the workflow, recorded as such;
 *   routing    department head, the fallback when there is none, escalation after its hours;
 *   stand-ins  a stand-in sees and decides the manager's task while the stand-in lasts;
 *   endings    a withdrawn request ends its workflow; the sweep starts a missing one;
 *   self       nobody decides their own request through the inbox either.
 *
 * Every condition names this section's own department, so the workflows it creates touch no
 * other section's requests; they and its groups and stand-ins are removed at the end.
 */

export async function run(ctx: E2EContext): Promise<void> {
  console.log('\nhr hierarchy and workflows');

  const { check, utcDb, adminAsBearer: admin } = ctx;
  const cal = await import('../../src/modules/hr/calendar/calendar.service');
  const engine = await import('../../src/modules/hr/workflow/workflow.engine');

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
  const clientKey = () => `wf-e2e-${Date.now().toString(36)}-${(keySeq += 1)}`;
  const today = cal.companyToday();
  const accountOf = async (id: number) => Number((await rows('SELECT account_id FROM hr_users WHERE id = ?', [id]))[0]?.account_id);

  /* ------------------------------------------------------------ fixtures */

  const dept = await admin.post('/admin/hr/departments', { name: `Workflow Dept ${tag}` });
  must('a department of its own', dept.status === 201, dept.json);
  const deptId = Number(dept.json.department?.id);

  const person = (name: string, extra: Json = {}) =>
    ctx.createSignedInHrEmployee({ name: `${name} ${tag}`, email: `wf.${name.toLowerCase().replace(/\s+/g, '.')}.${tag}@example.test`, ...extra });
  const boss = await person('Wanda Boss', { role: 'hr_manager' });
  const worker = await person('Walt Worker', { managerId: boss.id, joiningDate: '2024-01-01' });
  const second = await person('Sam Second');
  const memberA = await person('Gina Member');
  const memberB = await person('Gus Member');
  const head = await person('Hana Head');
  const standIn = await person('Stan Standin');
  const outsider = await person('Otto Outsider');
  for (const fixture of [worker, boss]) {
    const placed = await admin.patch(`/admin/hr/employees/${fixture.id}`, { departmentId: deptId });
    must('placed in the department', placed.status === 200, placed.json);
  }
  const [secondAcc, memberAAcc, memberBAcc, headAcc, standInAcc, bossAcc] = await Promise.all(
    [second, memberA, memberB, head, standIn, boss].map((fixture) => accountOf(fixture.id)),
  );

  const types = items(await admin.get('/admin/hr/leave-types'));
  const wfh = types.find((type) => type.kind === 'wfh' && type.isActive === true);
  must('there is a work-from-home type', Boolean(wfh));

  const isWorkingDay = async (date: string) => (await cal.countLeaveDays(worker.id, date, date, 'none')).days === 1;
  const ahead: string[] = [];
  for (let date = cal.addDays(today, 3); ahead.length < 12; date = cal.addDays(date, 1)) {
    if (await isWorkingDay(date)) ahead.push(date);
  }
  const askWfh = (date: string, client = worker.client) =>
    client.post('/hr/leave/requests', {
      leaveTypeId: Number(wfh!.id),
      startDate: date,
      endDate: date,
      halfDay: 'none',
      reason: 'Working from home',
      clientKey: clientKey(),
    });
  const inboxOf = (client: typeof boss.client) => client.get('/approvals/inbox?pageSize=50');
  const taskFor = async (client: typeof boss.client, recordType: string, recordId: number) =>
    items(await inboxOf(client)).find((item) => item.recordType === recordType && item.recordId === recordId);
  const statusOf = async (id: number) => String((await rows('SELECT status FROM hr_leave_requests WHERE id = ?', [id]))[0]?.status);
  const historyOf = async (recordType: string, id: number) =>
    (await rows(
      `SELECT h.action, h.actor_name, h.meta FROM wf_history h JOIN wf_instances i ON i.id = h.instance_id
        WHERE i.record_type = ? AND i.record_id = ? ORDER BY h.id`,
      [recordType, id],
    )) as Json[];

  const created: { workflows: number[]; groups: number[]; delegations: number[] } = { workflows: [], groups: [], delegations: [] };

  try {
    /* ------------------------------------------------------------ hierarchy */

    const tree = await admin.get(`/admin/hr/hierarchy/reports?managerId=${boss.id}`);
    check(
      'the org tree lists a manager’s direct reports, a page at a time',
      tree.status === 200 && items(tree).some((entry) => entry.userId === worker.id) && tree.json.pageSize === 20,
      tree.json,
    );
    const top = await admin.get(`/admin/hr/hierarchy/reports?q=${encodeURIComponent(`Wanda Boss ${tag}`)}`);
    check(
      'and the top: people who report to nobody, each with how many report to them',
      items(top).some((entry) => entry.userId === boss.id && entry.directReports >= 1),
      top.json,
    );
    const chain = await admin.get(`/admin/hr/hierarchy/chain/${worker.id}`);
    check('one person’s chain upwards', chain.status === 200 && chain.json.chain?.[0]?.userId === boss.id, chain.json);

    const noHeadYet = await admin.get('/admin/hr/departments');
    check(
      'a department shows its head, none yet',
      (noHeadYet.json.items as Json[]).find((entry) => entry.id === deptId)?.headUserId === null,
    );

    const selfStandIn = await boss.client.post('/approvals/delegations', {
      delegateAccountId: bossAcc,
      startsOn: today,
      endsOn: cal.addDays(today, 2),
    });
    const pastStandIn = await boss.client.post('/approvals/delegations', {
      delegateAccountId: standInAcc,
      startsOn: cal.addDays(today, -1),
      endsOn: cal.addDays(today, 2),
    });
    const notApprover = await worker.client.post('/approvals/delegations', {
      delegateAccountId: standInAcc,
      startsOn: today,
      endsOn: today,
    });
    check(
      'a stand-in cannot be oneself, cannot start in the past, and only approvers name one',
      selfStandIn.status === 400 && pastStandIn.status === 400 && notApprover.status === 403,
      { selfStandIn: selfStandIn.json, pastStandIn: pastStandIn.json, notApprover: notApprover.json },
    );

    /* ----------------------------------------------------------- the defaults */

    const list = await admin.get('/admin/hr/workflows');
    const defaults = items(list).filter((entry) => entry.isDefault);
    check(
      'there is a default workflow for every type',
      list.status === 200 &&
        ['leave', 'wfh', 'field', 'attendance_correction', 'permission'].every((type) =>
          defaults.some((entry) => entry.workflowType === type),
        ),
      defaults.map((entry) => entry.workflowType),
    );
    const wfhDefault = defaults.find((entry) => entry.workflowType === 'wfh')!;
    const conditioned = await admin.put(`/admin/hr/workflows/${wfhDefault.id}`, {
      ...wfhDefault,
      conditions: [{ field: 'department_id', operator: 'eq', value: deptId }],
    });
    const switchedOff = await admin.put(`/admin/hr/workflows/${wfhDefault.id}`, { ...wfhDefault, isActive: false });
    const removed = await admin.del(`/admin/hr/workflows/${wfhDefault.id}`);
    check(
      'the default stays the catch-all: no conditions, never off, never deleted',
      conditioned.status === 400 && switchedOff.status === 409 && removed.status === 409,
      { conditioned: conditioned.json, switchedOff: switchedOff.json, removed: removed.json },
    );
    const options = await admin.get('/admin/hr/workflows/options');
    check(
      'the builder is told the types, approver kinds and pools',
      options.status === 200 && (options.json.types as Json[]).length === 5 && (options.json.approverKinds as string[]).includes('department_head'),
    );

    /* ---------------------------------------------------- the default, through the inbox */

    const first = await askWfh(ahead[0]!);
    const firstId = Number(first.json.request?.id);
    must('work from home is asked for', first.status === 201, first.json);
    const bossTask = await taskFor(boss.client, 'leave_request', firstId);
    check(
      'it waits in the manager’s inbox, as their own task',
      bossTask?.reason === 'assigned' && bossTask?.stageName === 'Reporting manager' && bossTask?.subject?.userId === worker.id,
      bossTask,
    );
    check('the inbox count says so', Number((await boss.client.get('/approvals/inbox/count')).json.pending) >= 1);
    const ownView = await worker.client.get(`/approvals/records/leave_request/${firstId}`);
    check(
      'the employee sees their request’s workflow',
      ownView.status === 200 && ownView.json.workflow?.status === 'in_progress' && ownView.json.workflow?.history?.[0]?.action === 'submitted',
      ownView.json,
    );
    check(
      'somebody else does not',
      (await outsider.client.get(`/approvals/records/leave_request/${firstId}`)).status === 404,
    );
    const decided = await boss.client.post(`/approvals/tasks/${bossTask?.taskId}/approve`, { note: 'Fine' });
    check(
      'the manager approves from the inbox, and the request is approved',
      decided.status === 200 && decided.json.outcome === 'final' && (await statusOf(firstId)) === 'approved',
      decided.json,
    );

    /* ------------------------------------------------------- two stages */

    const twoStage = await admin.post('/admin/hr/workflows', {
      workflowType: 'wfh',
      name: `WFH two stages ${tag}`,
      priority: 50,
      conditions: [{ field: 'department_id', operator: 'eq', value: deptId }],
      stages: [
        { name: 'Manager', decision: 'any', approvers: [{ kind: 'reporting_manager' }] },
        { name: 'Second look', decision: 'any', approvers: [{ kind: 'specific', accountIds: [secondAcc] }] },
      ],
    });
    must('a two-stage workflow is created', twoStage.status === 201, twoStage.json);
    const twoStageId = Number(twoStage.json.workflow?.id);
    created.workflows.push(twoStageId);

    const inFlight = await askWfh(ahead[1]!); // stays on version 1 while the workflow changes
    const inFlightId = Number(inFlight.json.request?.id);
    const second1 = await askWfh(ahead[2]!);
    const second1Id = Number(second1.json.request?.id);
    const stage1 = await taskFor(boss.client, 'leave_request', second1Id);
    check('the condition picks it: stage 1 of 2', stage1?.stageCount === 2 && stage1?.workflowName === `WFH two stages ${tag}`, stage1);
    const moved = await boss.client.post(`/approvals/tasks/${stage1?.taskId}/approve`, { note: null });
    check(
      'the manager’s approval moves it on; the request still waits',
      moved.json.outcome === 'stage' && (await statusOf(second1Id)) === 'pending' && moved.json.workflow?.currentStageNo === 2,
      moved.json,
    );
    const again = await boss.client.post(`/hr/team/leave-requests/${second1Id}/approve`, { note: null });
    check(
      'and they cannot act on it again: it says who it waits for',
      again.status === 403 && again.json.code === 'not_your_turn' && String(again.json.message).includes(`Sam Second ${tag}`),
      again.json,
    );
    check(
      'the second approver is told and has it in their inbox',
      (await rows("SELECT id FROM hr_notifications WHERE user_id = ? AND kind = 'approval_needed'", [second.id])).length >= 1 &&
        (await taskFor(second.client, 'leave_request', second1Id))?.stageNo === 2,
    );
    const finalTask = await taskFor(second.client, 'leave_request', second1Id);
    const final = await second.client.post(`/approvals/tasks/${finalTask?.taskId}/approve`, { note: 'Agreed' });
    const leaveRow = (await rows('SELECT status, reviewer_name FROM hr_leave_requests WHERE id = ?', [second1Id]))[0];
    check(
      'the second approval decides it, in their name',
      final.json.outcome === 'final' && leaveRow?.status === 'approved' && leaveRow?.reviewer_name === `Sam Second ${tag}`,
      { final: final.json, leaveRow },
    );
    check(
      'its history tells the story',
      (await historyOf('leave_request', second1Id)).map((entry) => entry.action).join(',') === 'submitted,stage_completed,approved',
      await historyOf('leave_request', second1Id),
    );

    /* ------------------------------------------------------- override */

    const overridden = await askWfh(ahead[3]!);
    const overriddenId = Number(overridden.json.request?.id);
    const hrDecides = await admin.post(`/admin/hr/leave-requests/${overriddenId}/approve`, { note: 'Decided by HR' });
    check(
      'HR decides outside the workflow, and it is recorded as an override',
      hrDecides.status === 200 &&
        hrDecides.json.workflow?.via === 'override' &&
        (await statusOf(overriddenId)) === 'approved' &&
        (await historyOf('leave_request', overriddenId)).some((entry) => entry.action === 'overridden'),
      hrDecides.json,
    );

    /* -------------------------------------------- all must approve, and versions */

    const group = await admin.post('/admin/hr/approval-groups', {
      name: `Panel ${tag}`,
      memberAccountIds: [memberAAcc, memberBAcc],
    });
    must('an approval group is created', group.status === 201 && group.json.group?.members?.length === 2, group.json);
    const groupId = Number(group.json.group?.id);
    created.groups.push(groupId);

    const edited = await admin.put(`/admin/hr/workflows/${twoStageId}`, {
      name: `WFH two stages ${tag}`,
      priority: 50,
      conditions: [{ field: 'department_id', operator: 'eq', value: deptId }],
      stages: [
        { name: 'Manager', decision: 'any', approvers: [{ kind: 'reporting_manager' }] },
        { name: 'Panel', decision: 'all', approvers: [{ kind: 'group', groupId }] },
      ],
    });
    check('an edit bumps the version', edited.status === 200 && edited.json.workflow?.version === 2, edited.json);
    check(
      'a group in use cannot be deleted',
      (await admin.del(`/admin/hr/approval-groups/${groupId}`)).status === 409,
    );

    const flightTask = await taskFor(boss.client, 'leave_request', inFlightId);
    await boss.client.post(`/approvals/tasks/${flightTask?.taskId}/approve`, { note: null });
    check(
      'a request already in flight keeps its version: its second stage is still the one person',
      (await taskFor(second.client, 'leave_request', inFlightId))?.stageName === 'Second look' &&
        Number((await rows("SELECT definition_version FROM wf_instances WHERE record_type = 'leave_request' AND record_id = ?", [inFlightId]))[0]?.definition_version) === 1,
    );

    const panel = await askWfh(ahead[4]!);
    const panelId = Number(panel.json.request?.id);
    const panelStage1 = await taskFor(boss.client, 'leave_request', panelId);
    await boss.client.post(`/approvals/tasks/${panelStage1?.taskId}/approve`, { note: null });
    const aTask = await taskFor(memberA.client, 'leave_request', panelId);
    const aApproves = await memberA.client.post(`/approvals/tasks/${aTask?.taskId}/approve`, { note: null });
    check(
      'in an "all" stage one approval is not enough',
      aApproves.json.outcome === 'waiting' && (await statusOf(panelId)) === 'pending',
      aApproves.json,
    );
    const bTask = await taskFor(memberB.client, 'leave_request', panelId);
    const bApproves = await memberB.client.post(`/approvals/tasks/${bTask?.taskId}/approve`, { note: null });
    check('the last member’s approval decides it', bApproves.json.outcome === 'final' && (await statusOf(panelId)) === 'approved', bApproves.json);

    const refused = await askWfh(ahead[5]!);
    const refusedId = Number(refused.json.request?.id);
    await boss.client.post(`/approvals/tasks/${(await taskFor(boss.client, 'leave_request', refusedId))?.taskId}/approve`, { note: null });
    const rejectTask = await taskFor(memberA.client, 'leave_request', refusedId);
    const rejected = await memberA.client.post(`/approvals/tasks/${rejectTask?.taskId}/reject`, { note: 'Not that week' });
    check(
      'one rejection ends it, and the employee is told',
      rejected.json.outcome === 'final' &&
        (await statusOf(refusedId)) === 'rejected' &&
        (await rows("SELECT id FROM hr_notifications WHERE user_id = ? AND kind = 'leave_rejected' AND entity_id = ?", [worker.id, refusedId]))
          .length === 1 &&
        (await taskFor(memberB.client, 'leave_request', refusedId)) === undefined,
    );

    /* ---------------------------------- department head, fallback, escalation */

    const headFlow = await admin.post('/admin/hr/workflows', {
      workflowType: 'attendance_correction',
      name: `Corrections by the head ${tag}`,
      priority: 50,
      conditions: [{ field: 'department_id', operator: 'eq', value: deptId }],
      stages: [
        {
          name: 'Department head',
          decision: 'any',
          approvers: [{ kind: 'department_head' }],
          fallback: [{ kind: 'specific', accountIds: [secondAcc] }],
        },
      ],
    });
    must('a department-head workflow is created', headFlow.status === 201, headFlow.json);
    created.workflows.push(Number(headFlow.json.workflow?.id));

    const pastDays: string[] = [];
    for (let date = cal.addDays(today, -1); pastDays.length < 3; date = cal.addDays(date, -1)) {
      if (await isWorkingDay(date)) pastDays.push(date);
    }
    const noHead = await worker.client.post('/hr/attendance/regularisations', {
      workDate: pastDays[0],
      checkInAt: '09:00',
      checkOutAt: '18:00',
      reason: 'Forgot both punches',
    });
    const noHeadId = Number(noHead.json.request?.id);
    const fallbackTask = await taskFor(second.client, 'regularisation', noHeadId);
    check(
      'with no head named, the fallback takes it, and the history says why',
      fallbackTask?.via === 'fallback' && (await historyOf('regularisation', noHeadId)).some((entry) => entry.action === 'reassigned'),
      fallbackTask,
    );

    const named = await admin.put(`/admin/hr/departments/${deptId}/head`, { userId: head.id });
    check(
      'a department head is named, and audited',
      named.status === 200 &&
        named.json.department?.headUserId === head.id &&
        (await rows("SELECT id FROM audit_logs WHERE action = 'hr_department_head_set' AND entity_id = ?", [deptId])).length === 1,
      named.json,
    );
    const withHead = await worker.client.post('/hr/attendance/regularisations', {
      workDate: pastDays[1],
      checkInAt: '09:00',
      checkOutAt: '18:00',
      reason: 'Phone battery died',
    });
    const withHeadTask = await taskFor(head.client, 'regularisation', Number(withHead.json.request?.id));
    check('now the head decides', withHeadTask?.via === 'direct' && withHeadTask?.stageName === 'Department head', withHeadTask);

    const escalating = await admin.post('/admin/hr/workflows', {
      workflowType: 'permission',
      name: `Permission with escalation ${tag}`,
      priority: 50,
      conditions: [{ field: 'department_id', operator: 'eq', value: deptId }],
      stages: [
        {
          name: 'Manager',
          decision: 'any',
          approvers: [{ kind: 'reporting_manager' }],
          escalateAfterHours: 4,
          escalateTo: [{ kind: 'specific', accountIds: [secondAcc] }],
        },
      ],
    });
    must('an escalating workflow is created', escalating.status === 201, escalating.json);
    created.workflows.push(Number(escalating.json.workflow?.id));
    const permit = await worker.client.post('/hr/permissions/requests', {
      workDate: ahead[6],
      startTime: '10:00',
      endTime: '11:00',
      reason: 'Bank visit',
      clientKey: clientKey(),
    });
    const permitId = Number(permit.json.request?.id);
    must('a permission is asked for', permit.status === 201, permit.json);
    check('nobody else has it before its hours are up', (await taskFor(second.client, 'permission_request', permitId)) === undefined);
    await utcDb.query(
      `UPDATE wf_tasks t JOIN wf_instances i ON i.id = t.instance_id
          SET t.due_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE)
        WHERE i.record_type = 'permission_request' AND i.record_id = ?`,
      [permitId],
    );
    const escalatedCount = await engine.escalateDueTasks();
    const escalatedTask = await taskFor(second.client, 'permission_request', permitId);
    check(
      'once its hours are up it is escalated: added for the escalation approver, the manager can still act',
      escalatedCount >= 1 &&
        escalatedTask?.via === 'escalation' &&
        (await taskFor(boss.client, 'permission_request', permitId)) !== undefined &&
        (await historyOf('permission_request', permitId)).some((entry) => entry.action === 'escalated'),
      escalatedTask,
    );
    check('and only once', (await engine.escalateDueTasks()) === 0);
    const escalatedDecision = await second.client.post(`/approvals/tasks/${escalatedTask?.taskId}/approve`, { note: null });
    check(
      'the escalation approver decides it',
      escalatedDecision.json.outcome === 'final' &&
        String((await rows('SELECT status FROM hr_permission_requests WHERE id = ?', [permitId]))[0]?.status) === 'approved',
      escalatedDecision.json,
    );

    /* -------------------------------------------------------------- stand-ins */

    const delegation = await boss.client.post('/approvals/delegations', {
      delegateAccountId: standInAcc,
      startsOn: today,
      endsOn: cal.addDays(today, 3),
      reason: 'On leave',
    });
    must('the manager names a stand-in', delegation.status === 201 && delegation.json.delegation?.status === 'active', delegation.json);
    created.delegations.push(Number(delegation.json.delegation?.id));
    const overlap = await admin.post('/admin/hr/delegations', {
      delegatorAccountId: bossAcc,
      delegateAccountId: headAcc,
      startsOn: cal.addDays(today, 1),
      endsOn: cal.addDays(today, 2),
    });
    check('two stand-ins for the same days are refused', overlap.status === 409, overlap.json);

    const covered = await askWfh(ahead[7]!);
    const coveredId = Number(covered.json.request?.id);
    const standInTask = await taskFor(standIn.client, 'leave_request', coveredId);
    check(
      'the stand-in sees the manager’s task, marked as standing in',
      standInTask?.reason === 'stand_in' && standInTask?.standInFor === `Wanda Boss ${tag}`,
      standInTask,
    );
    const standInDecision = await standIn.client.post(`/approvals/tasks/${standInTask?.taskId}/approve`, { note: null });
    check(
      'and decides it; the history names whom they stood in for',
      standInDecision.json.outcome === 'stage' &&
        (await historyOf('leave_request', coveredId)).some(
          (entry) => entry.action === 'stage_completed' && JSON.stringify(entry.meta ?? {}).includes('standInFor'),
        ),
      standInDecision.json,
    );
    const ended = await boss.client.post(`/approvals/delegations/${delegation.json.delegation?.id}/revoke`);
    const afterEnd = await askWfh(ahead[8]!);
    check(
      'once ended, the stand-in no longer sees the manager’s tasks',
      ended.status === 200 && (await taskFor(standIn.client, 'leave_request', Number(afterEnd.json.request?.id))) === undefined,
    );
    const myStandIns = await boss.client.get('/approvals/delegations');
    check('the manager sees their stand-ins, paged', myStandIns.status === 200 && items(myStandIns).length >= 1, myStandIns.json);

    /* -------------------------------------------------------------- endings */

    const withdrawn = await askWfh(ahead[9]!);
    const withdrawnId = Number(withdrawn.json.request?.id);
    await worker.client.post(`/hr/leave/requests/${withdrawnId}/cancel`);
    check(
      'a withdrawn request ends its workflow and leaves the inbox',
      (await taskFor(boss.client, 'leave_request', withdrawnId)) === undefined &&
        (await rows("SELECT status FROM wf_instances WHERE record_type = 'leave_request' AND record_id = ?", [withdrawnId]))[0]?.status ===
          'cancelled',
    );

    const [orphan] = (await utcDb.query(
      `INSERT INTO hr_permission_requests (user_id, work_date, start_time, end_time, minutes, reason, status)
       VALUES (?, ?, '15:00:00', '15:30:00', 30, 'Written without a workflow', 'pending')`,
      [worker.id, ahead[10]],
    )) as unknown as [{ insertId: number }, unknown];
    const swept = await engine.sweepWorkflows();
    check(
      'the sweep gives a request with no workflow its workflow',
      swept.started >= 1 &&
        (await rows("SELECT id FROM wf_instances WHERE record_type = 'permission_request' AND record_id = ?", [orphan.insertId])).length === 1,
      swept,
    );

    /* -------------------------------------------------------------- self */

    const bossOwn = await askWfh(ahead[0]!, boss.client);
    const bossOwnId = Number(bossOwn.json.request?.id);
    const ownTask = (
      await rows(
        "SELECT t.id FROM wf_tasks t JOIN wf_instances i ON i.id = t.instance_id WHERE i.record_type = 'leave_request' AND i.record_id = ?",
        [bossOwnId],
      )
    )[0];
    const ownDecision = await boss.client.post(`/approvals/tasks/${ownTask?.id}/approve`, { note: null });
    check(
      'nobody decides their own request, not even through the inbox',
      bossOwn.status === 201 && ownDecision.status === 403 && ownDecision.json.code === 'own_request',
      ownDecision.json,
    );
  } finally {
    for (const id of created.workflows) await admin.del(`/admin/hr/workflows/${id}`);
    for (const id of created.groups) await admin.del(`/admin/hr/approval-groups/${id}`);
    for (const id of created.delegations) await admin.post(`/admin/hr/delegations/${id}/revoke`);
  }
}
