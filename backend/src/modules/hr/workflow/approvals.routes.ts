import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { requireApp, requireCsrfForCookieSession, requireOfficeActor } from '../../../middleware/actor';
import { asyncHandler } from '../../../middleware/errorHandler';
import { requireHrActor } from '../../../middleware/hrActor';
import { mobileSyncLimiter } from '../../../middleware/rateLimit';
import { validateBody, validateQuery } from '../../../middleware/validate';
import { forbidden, notFound } from '../../../utils/httpError';
import { clientIp } from '../../../utils/request';
import { holds } from '../../accounts/rbac.service';
import { tagAuth } from '../../../routeCatalogue';
import { pageQuerySchema } from '../hr.schema';
import { recordAccountAudit } from '../hrAudit';
import {
  createDelegation,
  findDelegation,
  listDelegations,
  revokeDelegation,
  searchAccounts,
} from '../hierarchy/hierarchy.service';
import { engineActorFor } from './workflow.actor';
import { canSeeWorkflow, decide, inbox, inboxCount, recordOfTask, workflowView, type EngineActor } from './workflow.engine';
import {
  RECORD_TYPES,
  delegationSchema,
  inboxQuerySchema,
  taskDecisionSchema,
  type RecordType,
} from './workflow.schema';

/**
 * The approval inbox (phase 6), mounted at `/api/approvals`, for everyone who approves:
 *
 *   the HR app        — a Bearer HR token (a team manager on their phone);
 *   HR self-service   — the website session of someone with an HR profile;
 *   the HR office     — the website session of HR staff (a telecalling profile, or none).
 *
 * Whoever it is, the inbox is the tasks they may act on now — their own, those of anyone
 * they stand in for, and the pools their permissions put them in — and a decision goes
 * through the request's workflow (`decide`), so it is checked the same way from every
 * screen. Here too each person names their own stand-in while they are away.
 */
export const approvalsRouter = Router();

/** Who is asking: the HR app's token, or a website session (with `hrm` access). */
const requireApprover: RequestHandler = tagAuth((request, response, next) => {
  const header = request.get('Authorization');
  if (header && header.toLowerCase().startsWith('bearer ')) {
    requireHrActor(request, response, next);
    return;
  }
  requireOfficeActor(request, response, (error?: unknown) => {
    if (error) {
      next(error);
      return;
    }
    requireApp('hrm')(request, response, next);
  });
}, 'approver');

/** CSRF for a website session's writes; the HR middleware already checked its own. */
const csrf: RequestHandler = (request, response, next) => {
  if (request.hrActor) {
    next();
    return;
  }
  requireCsrfForCookieSession(request, response, next);
};

approvalsRouter.use(requireApprover);

const idParam = z.coerce.number().int().positive();
function parseId(value: string | undefined, what: string): number {
  const result = idParam.safeParse(value);
  if (!result.success) throw notFound(`${what} not found.`);
  return result.data;
}

function auditActor(actor: EngineActor) {
  return { accountId: actor.accountId, name: actor.name, email: actor.email, profileId: actor.profileId, via: actor.via };
}

/* -------------------------------------------------------------------------- */
/* The inbox                                                                   */
/* -------------------------------------------------------------------------- */

approvalsRouter.get(
  '/inbox',
  validateQuery(inboxQuerySchema),
  asyncHandler(async (request, response) => {
    const { page, pageSize, workflowType } = response.locals.query as z.infer<typeof inboxQuerySchema>;
    response.json({ success: true, ...(await inbox(await engineActorFor(request), { page, pageSize, workflowType })) });
  }),
);

approvalsRouter.get(
  '/inbox/count',
  asyncHandler(async (request, response) => {
    response.json({ success: true, pending: await inboxCount(await engineActorFor(request)) });
  }),
);

/**
 * Approves or rejects the request behind an inbox task. The decision is the request's
 * workflow's: the next stage opens, or the request is decided, or an 'all' stage waits for
 * the others. Responds with the workflow as it now stands.
 */
for (const decision of ['approve', 'reject'] as const) {
  approvalsRouter.post(
    `/tasks/:taskId/${decision}`,
    mobileSyncLimiter,
    csrf,
    validateBody(taskDecisionSchema),
    asyncHandler(async (request, response) => {
      const taskId = parseId(request.params.taskId, 'Task');
      const { note } = request.body as z.infer<typeof taskDecisionSchema>;
      const record = await recordOfTask(taskId);
      if (!record) throw notFound('That approval was not found.');

      const actor = await engineActorFor(request);
      const step = await decide(record.recordType, record.recordId, actor, decision, note);

      const auditNoun: Record<RecordType, string> = {
        leave_request: 'leave',
        regularisation: 'regularisation',
        permission_request: 'permission',
        hr_request: 'request',
      };
      await recordAccountAudit({
        actor: auditActor(actor),
        action:
          step.outcome !== 'final'
            ? 'hr_workflow_stage_approved'
            : `hr_${auditNoun[record.recordType]}_${decision === 'approve' ? 'approved' : 'rejected'}`,
        entityType: record.recordType === 'hr_request' ? 'hr_request' : `hr_${record.recordType}`,
        entityId: record.recordId,
        summary: `${decision === 'approve' ? (step.outcome === 'final' ? 'Approved' : 'Approved a stage of') : 'Rejected'} ${
          step.info.typeLabel
        } for ${step.info.subjectName}: ${step.info.summary}`,
        meta: { note, outcome: step.outcome, via: step.via, taskId },
        ipAddress: clientIp(request),
      });

      response.json({
        success: true,
        outcome: step.outcome,
        workflow: await workflowView(record.recordType, record.recordId, actor),
      });
    }),
  );
}

/** A request's workflow: its stages, tasks and history — for its owner, its approvers, and HR. */
approvalsRouter.get(
  '/records/:recordType/:recordId',
  asyncHandler(async (request, response) => {
    const recordType = request.params.recordType as RecordType;
    if (!RECORD_TYPES.includes(recordType)) throw notFound('Request not found.');
    const recordId = parseId(request.params.recordId, 'Request');
    const actor = await engineActorFor(request);
    if (!(await canSeeWorkflow(recordType, recordId, actor))) throw notFound('Request not found.');
    response.json({ success: true, workflow: await workflowView(recordType, recordId, actor) });
  }),
);

/* -------------------------------------------------------------------------- */
/* Their own stand-in                                                          */
/* -------------------------------------------------------------------------- */

/** Approvers: those who may be handed approvals, or hand theirs over. */
const APPROVER_PERMISSIONS = [
  'hrm.team.manage',
  'hrm.leave.approve',
  'hrm.corrections.approve',
  'hrm.permission.approve',
  'hrm.requests.approve',
  'hrm.workflows.override',
];
const isApprover = (actor: EngineActor) => APPROVER_PERMISSIONS.some((code) => holds(actor.permissions, code));

approvalsRouter.get(
  '/delegations',
  validateQuery(pageQuerySchema),
  asyncHandler(async (request, response) => {
    const actor = await engineActorFor(request);
    const paging = response.locals.query as z.infer<typeof pageQuerySchema>;
    if (actor.accountId === null) {
      response.json({ success: true, items: [], total: 0, page: paging.page, pageSize: paging.pageSize });
      return;
    }
    const result = await listDelegations({ accountId: actor.accountId, status: 'all' }, paging);
    // Which side they are on: only one they GAVE can they end here.
    response.json({
      success: true,
      ...result,
      items: result.items.map((item) => ({
        ...item,
        direction: item.delegatorAccountId === actor.accountId ? 'given' : 'received',
      })),
    });
  }),
);

/** Names a stand-in for their own approvals while they are away. */
approvalsRouter.post(
  '/delegations',
  mobileSyncLimiter,
  csrf,
  validateBody(delegationSchema),
  asyncHandler(async (request, response) => {
    const actor = await engineActorFor(request);
    if (actor.accountId === null || !isApprover(actor)) {
      throw forbidden('Only someone who approves requests can name a stand-in.');
    }
    const input = request.body as z.infer<typeof delegationSchema>;
    const created = await createDelegation({ ...input, delegatorAccountId: actor.accountId }, { accountId: actor.accountId, name: actor.name });
    await recordAccountAudit({
      actor: auditActor(actor),
      action: 'hr_delegation_created',
      entityType: 'approver_delegation',
      entityId: created.id,
      summary: `${created.delegateName} stands in for ${created.delegatorName}, ${created.startsOn} to ${created.endsOn}`,
      meta: { reason: created.reason, self: true },
      ipAddress: clientIp(request),
    });
    response.status(201).json({ success: true, delegation: { ...created, direction: 'given' } });
  }),
);

approvalsRouter.post(
  '/delegations/:id/revoke',
  mobileSyncLimiter,
  csrf,
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id, 'Stand-in');
    const actor = await engineActorFor(request);
    const current = await findDelegation(id);
    // Only the person who handed over their approvals ends it here; HR ends any on the website.
    if (!current || actor.accountId === null || current.delegatorAccountId !== actor.accountId) {
      throw notFound('Stand-in not found.');
    }
    const ended = await revokeDelegation(id, { name: actor.name });
    await recordAccountAudit({
      actor: auditActor(actor),
      action: 'hr_delegation_revoked',
      entityType: 'approver_delegation',
      entityId: id,
      summary: `Ended ${ended.delegateName} standing in for ${ended.delegatorName}`,
      ipAddress: clientIp(request),
    });
    response.json({ success: true, delegation: { ...ended, direction: 'given' } });
  }),
);

const peopleQuerySchema = pageQuerySchema.extend({
  q: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((value) => (value ? value : undefined)),
});

/** People to choose a stand-in from — for approvers only. */
approvalsRouter.get(
  '/people',
  validateQuery(peopleQuerySchema),
  asyncHandler(async (request, response) => {
    const actor = await engineActorFor(request);
    if (!isApprover(actor)) throw forbidden('Only someone who approves requests can name a stand-in.');
    const { q, page, pageSize } = response.locals.query as z.infer<typeof peopleQuerySchema>;
    // Never themselves — left out before paging, so the total is right.
    response.json({ success: true, ...(await searchAccounts(q, { page, pageSize }, actor.accountId)) });
  }),
);
