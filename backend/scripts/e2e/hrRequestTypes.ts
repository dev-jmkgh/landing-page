import type { ApiResponse, E2EContext, Json } from './context';

/**
 * hrRequestTypes — HR's own kinds of request, with a form and approval steps (migration 046).
 *
 *   types      HR makes a type with a form; field keys come from the labels; a choice needs
 *              two options; "Profile update" stays as it is; the employee's list leaves it out;
 *   workflow   a type with approval steps gets its own workflow kind (`request:<id>`) and a
 *              default workflow; the builder offers its number, choice and yes/no answers;
 *   raising    the form is checked field by field; a valid request starts `pending`, named
 *              by its type, its answers kept as asked;
 *   approving  the manager's inbox shows it by its type's name; HR cannot close it while
 *              its steps run; approved, it goes to HR's queue (or is done), and the employee
 *              is told; declined, it is closed with the note;
 *   conditions a workflow testing a form answer (amount above a limit) adds HR's step;
 *              a condition on an answer the form does not have is refused;
 *   endings    withdrawn while pending ends its workflow; HR raising one for an employee;
 *              the old app's category still raises a request of the built-in type;
 *   deleting   a used type cannot be deleted, an unused one goes with its workflows.
 *
 * The types it makes are switched off at the end; their names carry the run's tag.
 */

export async function run(ctx: E2EContext): Promise<void> {
  console.log('\nhr request types');

  const { check, utcDb, adminAsBearer: admin } = ctx;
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
  const clientKey = () => `rt-e2e-${Date.now().toString(36)}-${(keySeq += 1)}`;

  const person = (name: string, extra: Json = {}) =>
    ctx.createSignedInHrEmployee({ name: `${name} ${tag}`, email: `rt.${name.toLowerCase().replace(/\s+/g, '.')}.${tag}@example.test`, ...extra });
  const boss = await person('Rhea Boss', { role: 'hr_manager' });
  const worker = await person('Ravi Asker', { managerId: boss.id });

  const statusOf = async (id: number) => String((await rows('SELECT status FROM hr_requests WHERE id = ?', [id]))[0]?.status);
  const instanceOf = async (id: number) =>
    (await rows("SELECT status, workflow_type FROM wf_instances WHERE record_type = 'hr_request' AND record_id = ?", [id]))[0];
  const noticeKinds = async (userId: number, requestId: number) =>
    (await rows("SELECT kind FROM hr_notifications WHERE user_id = ? AND entity_type = 'request' AND entity_id = ? ORDER BY id", [
      userId,
      requestId,
    ])).map((row) => String(row.kind));
  const taskFor = async (client: typeof boss.client, recordId: number, query = '') =>
    items(await client.get(`/approvals/inbox?pageSize=50${query}`)).find(
      (item) => item.recordType === 'hr_request' && item.recordId === recordId,
    );
  /** HR deciding from the office pages: whoever may approve requests, as the engine sees them. */
  const hrActor = {
    accountId: null,
    name: `HR Desk ${tag}`,
    email: null,
    hrUserId: null,
    reviewer: { type: 'admin' as const, id: ctx.adminId, name: `HR Desk ${tag}` },
    permissions: new Set(['hrm.requests.approve']),
    via: 'cookie' as const,
    profileId: null,
  };

  const created: { types: number[]; workflows: number[] } = { types: [], workflows: [] };

  try {
    /* ---------------------------------------------------------------- types */

    const badChoice = await admin.post('/admin/hr/request-types', {
      name: `Broken ${tag}`,
      fields: [{ label: 'Pick one', kind: 'choice', options: ['Only'] }],
    });
    check(
      'a choice needs at least two options',
      badChoice.status === 422 && Boolean(badChoice.json.errors?.['fields.0.options']),
      badChoice.json,
    );

    const advance = await admin.post('/admin/hr/request-types', {
      name: `Salary advance ${tag}`,
      description: 'An advance on next month’s pay.',
      fields: [
        { label: 'Amount', kind: 'number', required: true, hint: 'In rupees' },
        { label: 'Reason for it', kind: 'choice', required: true, options: ['Medical', 'Family', 'Other'] },
        { label: 'Needed by', kind: 'date' },
        { label: 'Urgent', kind: 'yes_no' },
      ],
      needsApproval: true,
      afterApproval: 'hr',
    });
    must('HR makes a request type with a form and approval steps', advance.status === 201, advance.json);
    const advanceType = advance.json.requestType as Json;
    const advanceId = Number(advanceType.id);
    created.types.push(advanceId);
    const keys = (advanceType.fields as Json[]).map((field) => field.key);
    check(
      'each field gets a key from its label, and the type its own workflow kind',
      keys.join(',') === 'amount,reason_for_it,needed_by,urgent' && advanceType.workflowType === `request:${advanceId}`,
      advanceType,
    );

    const profileType = items(await admin.get('/admin/hr/request-types')).find((type) => type.code === 'profile_update');
    const profileEdit = await admin.put(`/admin/hr/request-types/${profileType?.id}`, { name: 'Details', fields: [] });
    check('“Profile update” stays as it is', profileType?.isEditable === false && profileEdit.status === 409, profileEdit.json);

    const offered = items(await worker.client.get('/hr/requests/types'));
    check(
      'the employee sees the new type with its form, and not “Profile update”',
      offered.some((type) => type.id === advanceId && (type.fields as Json[]).length === 4 && type.needsApproval === true) &&
        !offered.some((type) => type.category === 'profile_update') &&
        offered.some((type) => type.isSystem === true && type.category === 'letter'),
      offered.map((type) => type.name),
    );

    /* ------------------------------------------------------------- workflow */

    const options = await admin.get('/admin/hr/workflows/options');
    const option = (options.json.types as Json[]).find((type) => type.code === `request:${advanceId}`);
    check(
      'the workflow builder offers the type, with its testable answers',
      option?.label === `Salary advance ${tag}` &&
        (option?.formFields as Json[]).map((field) => field.field).join(',') === 'form.amount,form.reason_for_it,form.urgent',
      option,
    );
    const defaults = items(await admin.get(`/admin/hr/workflows?workflowType=request:${advanceId}`));
    check(
      'and it has a default workflow: the reporting manager, HR when there is none',
      defaults.length === 1 &&
        defaults[0]?.isDefault === true &&
        (defaults[0]?.stages as Json[])[0]?.approvers?.[0]?.kind === 'reporting_manager',
      defaults,
    );

    /* -------------------------------------------------------------- raising */

    const ask = (answers: Json, extra: Json = {}, client = worker.client) =>
      client.post('/hr/requests', { requestTypeId: advanceId, answers, details: 'For a family event', clientKey: clientKey(), ...extra });

    const missing = await ask({ reason_for_it: 'Family' });
    const wrongChoice = await ask({ amount: 1000, reason_for_it: 'Holiday' });
    const notNumber = await ask({ amount: 'lots', reason_for_it: 'Family' });
    check(
      'the form is checked field by field',
      missing.status === 400 &&
        Boolean(missing.json.errors?.['answers.amount'] ?? missing.json.fieldErrors?.['answers.amount'] ?? JSON.stringify(missing.json).includes('answers.amount')) &&
        wrongChoice.status === 400 &&
        notNumber.status === 400,
      { missing: missing.json, wrongChoice: wrongChoice.json, notNumber: notNumber.json },
    );

    const first = await ask({ amount: '25,000', reason_for_it: 'Family', urgent: true });
    must('a valid request is raised', first.status === 201, first.json);
    const firstReq = first.json.request as Json;
    const firstId = Number(firstReq.id);
    check(
      'it starts pending, named by its type, with its answers as asked',
      firstReq.status === 'pending' &&
        firstReq.typeName === `Salary advance ${tag}` &&
        firstReq.subject === `Salary advance ${tag}` &&
        firstReq.hasApproval === true &&
        (firstReq.answers as Json[]).find((answer) => answer.key === 'amount')?.text === '25,000' &&
        (firstReq.answers as Json[]).find((answer) => answer.key === 'urgent')?.text === 'Yes',
      firstReq,
    );

    /* ------------------------------------------------------------ approving */

    const bossTask = await taskFor(boss.client, firstId);
    check(
      'the manager’s inbox shows it by its type, with the answers',
      bossTask?.typeLabel === `Salary advance ${tag}` &&
        (bossTask?.details as Json[]).some((detail) => detail.label === 'Amount' && detail.value === '25,000') &&
        bossTask?.requestReason === 'For a family event',
      bossTask,
    );
    check(
      'the inbox filters every request type together, and apart from leave',
      Boolean(await taskFor(boss.client, firstId, '&workflowType=request')) &&
        !(await taskFor(boss.client, firstId, '&workflowType=leave')),
    );
    const hrTooEarly = await admin.post(`/admin/hr/requests/${firstId}/status`, { status: 'in_progress' });
    check('HR cannot pick it up while its approval steps run', hrTooEarly.status === 400, hrTooEarly.json);

    const approved = await boss.client.post(`/approvals/tasks/${bossTask?.taskId}/approve`, { note: 'Fine by me' });
    check(
      'approved, it goes to HR’s queue, and the employee is told',
      approved.status === 200 &&
        approved.json.outcome === 'final' &&
        (await statusOf(firstId)) === 'open' &&
        (await instanceOf(firstId))?.status === 'approved' &&
        (await noticeKinds(worker.id, firstId)).includes('request_approved'),
      approved.json,
    );
    const progress = await worker.client.get(`/approvals/records/hr_request/${firstId}`);
    check(
      'the employee sees its approval history',
      progress.status === 200 && progress.json.workflow?.typeLabel === `Salary advance ${tag}` && progress.json.workflow?.status === 'approved',
      progress.json,
    );
    const resolved = await admin.post(`/admin/hr/requests/${firstId}/status`, { status: 'resolved', note: 'Paid' });
    check('then HR resolves it as any request', resolved.status === 200 && (await statusOf(firstId)) === 'resolved', resolved.json);

    /* ----------------------------------------------------------- conditions */

    const badCondition = await admin.post('/admin/hr/workflows', {
      workflowType: `request:${advanceId}`,
      name: `Big advance ${tag}`,
      conditions: [{ field: 'form.reason_for_it', operator: 'eq', value: 'Holiday' }],
      stages: [{ name: 'HR', approvers: [{ kind: 'permission', code: 'hrm.requests.approve' }] }],
    });
    const unknownAnswer = await admin.post('/admin/hr/workflows', {
      workflowType: `request:${advanceId}`,
      name: `Big advance ${tag}`,
      conditions: [{ field: 'form.no_such_field', operator: 'gt', value: 5 }],
      stages: [{ name: 'HR', approvers: [{ kind: 'permission', code: 'hrm.requests.approve' }] }],
    });
    check(
      'a condition must test an answer the form has, with one of its options',
      badCondition.status === 400 && unknownAnswer.status === 400,
      { badCondition: badCondition.json, unknownAnswer: unknownAnswer.json },
    );

    const big = await admin.post('/admin/hr/workflows', {
      workflowType: `request:${advanceId}`,
      name: `Big advance ${tag}`,
      priority: 50,
      conditions: [{ field: 'form.amount', operator: 'gt', value: 50000 }],
      stages: [
        { name: 'Manager', approvers: [{ kind: 'reporting_manager' }] },
        { name: 'HR', approvers: [{ kind: 'permission', code: 'hrm.requests.approve' }] },
      ],
    });
    must('a workflow can test a form answer', big.status === 201, big.json);
    created.workflows.push(Number(big.json.workflow?.id));

    const large = await ask({ amount: 80000, reason_for_it: 'Medical' });
    const largeId = Number(large.json.request?.id);
    const largeTask = await taskFor(boss.client, largeId);
    check('an amount above the limit gets two steps', largeTask?.stageCount === 2 && largeTask?.stageName === 'Manager', largeTask);
    const step1 = await boss.client.post(`/approvals/tasks/${largeTask?.taskId}/approve`, { note: null });
    check('the manager’s approval moves it on to HR', step1.json.outcome === 'stage' && (await statusOf(largeId)) === 'pending', step1.json);
    const hrStep = await engine.decide('hr_request', largeId, hrActor, 'approve', 'Approved by HR');
    check('HR’s approval decides it', hrStep.outcome === 'final' && (await statusOf(largeId)) === 'open', hrStep.outcome);

    const small = await ask({ amount: 5000, reason_for_it: 'Medical' });
    const smallTask = await taskFor(boss.client, Number(small.json.request?.id));
    check('an amount under the limit keeps the one step', smallTask?.stageCount === 1, smallTask);

    /* ----------------------------------------- done on approval, and declining */

    const holiday = await admin.post('/admin/hr/request-types', {
      name: `Holiday work ${tag}`,
      fields: [],
      needsApproval: true,
      afterApproval: 'done',
    });
    must('a type whose approval completes it', holiday.status === 201, holiday.json);
    const holidayId = Number(holiday.json.requestType?.id);
    created.types.push(holidayId);

    const noSubject = await worker.client.post('/hr/requests', { requestTypeId: holidayId, clientKey: clientKey() });
    check('a type with no form needs a subject', noSubject.status === 400, noSubject.json);
    const askHoliday = () =>
      worker.client.post('/hr/requests', { requestTypeId: holidayId, subject: 'Working on the festival day', clientKey: clientKey() });

    const yes = await askHoliday();
    const yesId = Number(yes.json.request?.id);
    const yesTask = await taskFor(boss.client, yesId);
    await boss.client.post(`/approvals/tasks/${yesTask?.taskId}/approve`, { note: null });
    const yesCancel = await worker.client.post(`/hr/requests/${yesId}/cancel`);
    check(
      'approved, it is done: closed, and no longer the employee’s to cancel',
      (await statusOf(yesId)) === 'approved' && yesCancel.status === 400,
      yesCancel.json,
    );

    const no = await askHoliday();
    const noId = Number(no.json.request?.id);
    const noTask = await taskFor(boss.client, noId);
    const declined = await boss.client.post(`/approvals/tasks/${noTask?.taskId}/reject`, { note: 'Not this year' });
    const noDetail = await worker.client.get(`/hr/requests/${noId}`);
    check(
      'declined, it is closed with the note, and the employee is told',
      declined.status === 200 &&
        (await statusOf(noId)) === 'rejected' &&
        noDetail.json.request?.resolutionNote === 'Not this year' &&
        (await noticeKinds(worker.id, noId)).includes('request_rejected'),
      noDetail.json,
    );

    /* -------------------------------------------------------------- endings */

    const withdrawn = await askHoliday();
    const withdrawnId = Number(withdrawn.json.request?.id);
    const cancelled = await worker.client.post(`/hr/requests/${withdrawnId}/cancel`);
    check(
      'withdrawn while pending, its workflow ends with it',
      cancelled.status === 200 && (await statusOf(withdrawnId)) === 'cancelled' && (await instanceOf(withdrawnId))?.status === 'cancelled' &&
        !(await taskFor(boss.client, withdrawnId)),
      cancelled.json,
    );

    const forThem = await admin.post('/admin/hr/requests', {
      userId: worker.id,
      requestTypeId: advanceId,
      answers: { amount: 3000, reason_for_it: 'Other' },
      clientKey: clientKey(),
    });
    check(
      'HR raises one for the employee, and it goes through the steps too',
      forThem.status === 201 && forThem.json.request?.status === 'pending' && forThem.json.request?.createdVia === 'on_behalf',
      forThem.json,
    );

    const oldWay = await worker.client.post('/hr/requests', {
      category: 'letter',
      subject: 'Experience letter please',
      clientKey: clientKey(),
    });
    check(
      'the old app’s category raises a request of the built-in type, straight to HR',
      oldWay.status === 201 &&
        oldWay.json.request?.status === 'open' &&
        oldWay.json.request?.typeName === 'Letter' &&
        oldWay.json.request?.hasApproval === false &&
        Number(oldWay.json.request?.requestTypeId) > 0,
      oldWay.json,
    );

    /* ------------------------------------------------------------- deleting */

    const usedDelete = await admin.del(`/admin/hr/request-types/${advanceId}`);
    check('a type with requests cannot be deleted', usedDelete.status === 409, usedDelete.json);
    const spare = await admin.post('/admin/hr/request-types', { name: `Spare ${tag}`, needsApproval: true });
    const spareId = Number(spare.json.requestType?.id);
    const spareDelete = await admin.del(`/admin/hr/request-types/${spareId}`);
    check(
      'an unused one is deleted, with its workflows',
      spareDelete.status === 200 &&
        (await rows('SELECT id FROM wf_definitions WHERE workflow_type = ?', [`request:${spareId}`])).length === 0,
      spareDelete.json,
    );
  } finally {
    for (const id of created.workflows) await admin.del(`/admin/hr/workflows/${id}`);
    // Requests name them, so they are switched off rather than deleted.
    for (const id of created.types) {
      const type = items(await admin.get('/admin/hr/request-types')).find((entry) => entry.id === id);
      if (type) {
        await admin.put(`/admin/hr/request-types/${id}`, {
          name: type.name,
          description: type.description,
          fields: type.fields,
          needsApproval: type.needsApproval,
          afterApproval: type.afterApproval,
          isActive: false,
        });
      }
    }
  }
}
