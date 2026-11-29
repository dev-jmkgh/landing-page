import { Router, type Request } from 'express';
import { z } from 'zod';
import { queryOne, type RowDataPacket } from '../../../db/pool';
import { requireHrActor } from '../../../middleware/hrActor';
import { requirePermission } from '../../accounts/rbac.service';
import { asyncHandler } from '../../../middleware/errorHandler';
import { mobileSyncLimiter } from '../../../middleware/rateLimit';
import { validateBody, validateQuery } from '../../../middleware/validate';
import { forbidden, notFound } from '../../../utils/httpError';
import { clientIp } from '../../../utils/request';
import { REGULARISATION_STATUSES } from '../attendance/attendance.schema';
import { findById as findRegularisation } from '../attendance/regularisation.service';
import { actorCanAct, decide } from '../workflow/workflow.engine';
import { engineActorFromHr } from '../workflow/workflow.actor';
import { pageQuerySchema } from '../hr.schema';
import { recordHrAppAudit } from '../hrAudit';
import { listRequests } from '../leave/leave.repository';
import {
  decisionSchema,
  teamLeaveQuerySchema,
  teamMembersQuerySchema,
  type DecisionInput,
} from '../leave/leave.schema';
import { findLeaveRequest, findLeaveRequestRow } from '../leave/leave.service';
import { assertCanDecide, listTeamMembers, listTeamRegularisations, teamApprovalCounts } from './team.service';
import { teamScopeFor } from './teamScope';

/**
 * A team manager's view of their direct reports — the HR app, Bearer-only through
 * `requireHrActor`, and `hr_manager` or above for every route.
 *
 * A manager decides their team's work from home and field work, and attendance
 * corrections. Leave they can see but not decide: that is HR's, on the admin portal.
 *
 * The team is the manager's direct reports, or every other employee for an hr_admin —
 * see `teamScope.ts`. A manager never decides their own requests (403), and a request
 * from outside their team does not exist as far as they can tell (404).
 *
 * Decisions are written with reviewer type 'manager', audited with `recordHrAppAudit`
 * (the admin `recordAudit` needs an admin-portal actor), and the employee is notified by
 * the shared decision code.
 */
export const hrTeamRouter = Router();

hrTeamRouter.use(requireHrActor, requirePermission('hrm.team.manage'));

const idParam = z.coerce.number().int().positive();

function parseId(value: string | undefined): number {
  const result = idParam.safeParse(value);
  if (!result.success) throw notFound('Request not found.');
  return result.data;
}

/** The manager with their employee code, so the audit label names them unambiguously. */
async function auditActor(request: Request) {
  const row = await queryOne<RowDataPacket & { employee_code: string }>(
    'SELECT employee_code FROM hr_users WHERE id = ? LIMIT 1',
    [request.hrActor!.id],
  );
  return { ...request.hrActor!, employeeCode: row?.employee_code };
}

/* -------------------------------------------------------------------------- */
/* Members and counts                                                          */
/* -------------------------------------------------------------------------- */

hrTeamRouter.get(
  '/members',
  validateQuery(teamMembersQuerySchema),
  asyncHandler(async (request, response) => {
    const { q, page, pageSize } = response.locals.query as z.infer<typeof teamMembersQuerySchema>;
    const result = await listTeamMembers(teamScopeFor(request.hrActor!), { q, page, pageSize });
    response.json({ success: true, ...result });
  }),
);

hrTeamRouter.get(
  '/approvals/count',
  asyncHandler(async (request, response) => {
    response.json({ success: true, ...(await teamApprovalCounts(request.hrActor!)) });
  }),
);

/* -------------------------------------------------------------------------- */
/* Leave                                                                       */
/* -------------------------------------------------------------------------- */

hrTeamRouter.get(
  '/leave-requests',
  validateQuery(teamLeaveQuerySchema),
  asyncHandler(async (request, response) => {
    const { status, scope, page, pageSize } = response.locals.query as z.infer<typeof teamLeaveQuerySchema>;
    const result = await listRequests(
      {
        status,
        team: teamScopeFor(request.hrActor!),
        teamDecidable: scope === 'decidable',
        leaveOnly: scope === 'leave',
        order: 'queue',
      },
      { page, pageSize },
    );
    response.json({ success: true, ...result });
  }),
);

for (const decision of ['approve', 'reject'] as const) {
  hrTeamRouter.post(
    `/leave-requests/:id/${decision}`,
    mobileSyncLimiter,
    validateBody(decisionSchema),
    asyncHandler(async (request, response) => {
      const id = parseId(request.params.id);
      const { note } = request.body as DecisionInput;

      const row = await findLeaveRequestRow(id);
      if (!row) throw notFound('Request not found.');

      // A task on the request's workflow (phase 6) is permission enough, whatever the team.
      // Without one, the team rules answer as they always did.
      const actor = await engineActorFromHr(request);
      if (!(await actorCanAct('leave_request', id, actor))) {
        await assertCanDecide(teamScopeFor(request.hrActor!), row.user_id);
        // Leave is decided by HR on the admin portal, which sees the balance and can change
        // the dates or the paid days. Work from home and field work are the manager's.
        if (row.type_kind === 'leave') throw forbidden('Leave requests are decided by HR.');
      }

      const step = await decide('leave_request', id, actor, decision, note);
      const decided = (await findLeaveRequest(id))!;

      await recordHrAppAudit({
        actor: await auditActor(request),
        action:
          step.outcome !== 'final' ? 'hr_workflow_stage_approved' : decision === 'approve' ? 'hr_leave_approved' : 'hr_leave_rejected',
        entityType: 'hr_leave_request',
        entityId: id,
        summary: `${decision === 'approve' ? 'Approved' : 'Rejected'} ${decided.leaveType.name} for ${
          decided.employeeName
        } (${decided.startDate}${decided.endDate !== decided.startDate ? ` to ${decided.endDate}` : ''})`,
        meta: { days: decided.days, note, employeeId: decided.userId },
        ipAddress: clientIp(request),
      });

      response.json({ success: true, request: decided });
    }),
  );
}

/* -------------------------------------------------------------------------- */
/* Attendance corrections                                                      */
/* -------------------------------------------------------------------------- */

const teamRegularisationQuerySchema = pageQuerySchema.extend({
  status: z.enum([...REGULARISATION_STATUSES, 'all']).default('pending'),
});

hrTeamRouter.get(
  '/regularisations',
  validateQuery(teamRegularisationQuerySchema),
  asyncHandler(async (request, response) => {
    const { status, page, pageSize } = response.locals.query as z.infer<typeof teamRegularisationQuerySchema>;
    const result = await listTeamRegularisations(teamScopeFor(request.hrActor!), status, { page, pageSize });
    response.json({ success: true, ...result });
  }),
);

for (const decision of ['approve', 'reject'] as const) {
  hrTeamRouter.post(
    `/regularisations/:id/${decision}`,
    mobileSyncLimiter,
    validateBody(decisionSchema),
    asyncHandler(async (request, response) => {
      const id = parseId(request.params.id);
      const { note } = request.body as DecisionInput;

      const existing = await findRegularisation(id);
      if (!existing) throw notFound('Request not found.');
      const actor = await engineActorFromHr(request);
      if (!(await actorCanAct('regularisation', id, actor))) {
        await assertCanDecide(teamScopeFor(request.hrActor!), existing.userId);
      }

      // Through its workflow, which calls the same approve/reject the admin queue uses: it
      // writes the corrected session, recomputes the day and notifies the employee.
      const step = await decide('regularisation', id, actor, decision, note);

      await recordHrAppAudit({
        actor: await auditActor(request),
        action:
          step.outcome !== 'final'
            ? 'hr_workflow_stage_approved'
            : decision === 'approve'
              ? 'hr_regularisation_approved'
              : 'hr_regularisation_rejected',
        entityType: 'hr_regularisation',
        entityId: id,
        summary: `${decision === 'approve' ? 'Approved' : 'Rejected'} attendance correction for ${
          existing.employeeName ?? 'an employee'
        } on ${existing.workDate}`,
        meta: { note, employeeId: existing.userId },
        ipAddress: clientIp(request),
      });

      response.json({ success: true, request: await findRegularisation(id) });
    }),
  );
}
