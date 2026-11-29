import { Router } from 'express';
import { z } from 'zod';
import { requireActor, requireCsrfForCookieSession } from '../../../middleware/actor';
import { asyncHandler } from '../../../middleware/errorHandler';
import { validateBody, validateQuery } from '../../../middleware/validate';
import { HttpError, forbidden, notFound } from '../../../utils/httpError';
import { clientIp } from '../../../utils/request';
import { holds, requestPermissions, requirePermission } from '../../accounts/rbac.service';
import { recordAudit } from '../../telecalling/activity/activity.repository';
import { HR_VOICE } from '../leave/leave.service';
import { creatorFrom, onBehalfTarget } from '../onBehalf';
import { decide } from '../workflow/workflow.engine';
import { engineActorFromOffice } from '../workflow/workflow.actor';
import {
  adminPermissionApplySchema,
  adminPermissionPreviewQuerySchema,
  adminPermissionsQuerySchema,
  permissionDecisionSchema,
  permissionUsageQuerySchema,
  type AdminPermissionApplyInput,
} from './permission.schema';
import {
  announceAddedPermission,
  applyForPermission,
  countPendingPermissions,
  durationText,
  findPermission,
  listPermissions,
  permissionUsage,
  previewPermission,
} from './permission.service';

/**
 * Permission on the admin portal, mounted at `/api/admin/hr` (migration 044).
 *
 * Reads need `hrm.permission.view`; deciding `hrm.permission.approve`; asking for an
 * employee `hrm.permission.create` — and approving it in the same step needs the approve
 * permission as well, so raising something for someone never skips a decision the creator
 * could not otherwise make. Every write is audited.
 */
export const hrPermissionAdminRouter = Router();

hrPermissionAdminRouter.use(requireActor);

const idParam = z.coerce.number().int().positive();

function parseId(value: string | undefined): number {
  const result = idParam.safeParse(value);
  if (!result.success) throw notFound('Permission request not found.');
  return result.data;
}

const write = (permission: string) => [requirePermission(permission), requireCsrfForCookieSession];

const slot = (request: { workDate: string; startTime: string; endTime: string; minutes: number }) =>
  `${request.workDate} ${request.startTime}–${request.endTime}, ${durationText(request.minutes)}`;

/** The queue: pending first, oldest first within them; decided ones after. */
hrPermissionAdminRouter.get(
  '/permission-requests',
  requirePermission('hrm.permission.view'),
  validateQuery(adminPermissionsQuerySchema),
  asyncHandler(async (_request, response) => {
    const { page, pageSize, ...filters } = response.locals.query as z.infer<typeof adminPermissionsQuerySchema>;
    response.json({ success: true, ...(await listPermissions({ ...filters, order: 'queue' }, { page, pageSize })) });
  }),
);

/** The nav badge. Registered before `/:id`. */
hrPermissionAdminRouter.get(
  '/permission-requests/count',
  requirePermission('hrm.permission.view'),
  asyncHandler(async (_request, response) => {
    response.json({ success: true, pending: await countPendingPermissions() });
  }),
);

/** One employee's month: the allowance, approved and pending minutes, and what is left. */
hrPermissionAdminRouter.get(
  '/permission-requests/usage',
  requirePermission('hrm.permission.view', 'hrm.permission.create'),
  validateQuery(permissionUsageQuerySchema),
  asyncHandler(async (_request, response) => {
    const { userId, month } = response.locals.query as z.infer<typeof permissionUsageQuerySchema>;
    await onBehalfTarget(userId).catch((error: unknown) => {
      // A deleted employee's history is still readable.
      if ((error as { code?: string }).code !== 'employee_deleted') throw error;
    });
    response.json({ success: true, usage: await permissionUsage(userId, month) });
  }),
);

/** What asking for this employee would do, before HR confirms. */
hrPermissionAdminRouter.get(
  '/permission-requests/preview',
  requirePermission('hrm.permission.create'),
  validateQuery(adminPermissionPreviewQuerySchema),
  asyncHandler(async (_request, response) => {
    const { userId, ...draft } = response.locals.query as z.infer<typeof adminPermissionPreviewQuerySchema>;
    await onBehalfTarget(userId);
    response.json({ success: true, ...(await previewPermission(userId, draft, HR_VOICE)) });
  }),
);

hrPermissionAdminRouter.get(
  '/permission-requests/:id',
  requirePermission('hrm.permission.view'),
  asyncHandler(async (request, response) => {
    const found = await findPermission(parseId(request.params.id));
    if (!found) throw notFound('Permission request not found.');
    response.json({ success: true, request: found });
  }),
);

/**
 * Asks for permission FOR an employee. It waits for a decision like any request, unless
 * `approveNow` — which needs `hrm.permission.approve` too, and is audited as its own act.
 */
hrPermissionAdminRouter.post(
  '/permission-requests',
  ...write('hrm.permission.create'),
  validateBody(adminPermissionApplySchema),
  asyncHandler(async (request, response) => {
    const { userId, approveNow, note, ...input } = request.body as AdminPermissionApplyInput;

    if (approveNow && !holds(await requestPermissions(request, 'hrm'), 'hrm.permission.approve')) {
      throw forbidden('You can ask for permission for an employee, but not approve it. Leave "approve now" off.');
    }
    const employee = await onBehalfTarget(userId);
    const creator = creatorFrom(request);

    const created = await applyForPermission(userId, input, { creator, approveNow });
    if (created.deduplicated) {
      response.json({ success: true, request: created.request, deduplicated: true, approvalError: null });
      return;
    }

    await recordAudit({
      actor: request.actor!,
      action: 'hr_permission_created_on_behalf',
      entityType: 'hr_permission_request',
      entityId: created.request.id,
      summary: `Asked for permission for ${employee.name} (${employee.employeeCode}): ${slot(created.request)}`,
      meta: { userId, workDate: input.workDate, startTime: input.startTime, endTime: input.endTime, reason: input.reason },
      ipAddress: clientIp(request),
    });

    let result = created.request;
    let approvalError: string | null = null;
    if (approveNow) {
      try {
        const step = await decide('permission_request', created.request.id, await engineActorFromOffice(request), 'approve', note);
        result = (await findPermission(created.request.id))!;
        if (step.outcome !== 'final') {
          approvalError = 'Approved for this stage; it now waits for the next stage of its workflow.';
          await announceAddedPermission(created.request, creator);
        }
        await recordAudit({
          actor: request.actor!,
          action: step.outcome === 'final' ? 'hr_permission_approved' : 'hr_workflow_stage_approved',
          entityType: 'hr_permission_request',
          entityId: result.id,
          summary: `Approved permission for ${result.employeeName} (${slot(result)}), on raising it`,
          meta: { note, onBehalf: true },
          ipAddress: clientIp(request),
        });
      } catch (error) {
        // Raised, but refused approval: it stays pending, HR is shown why, and the employee
        // gets the notice the approval would have replaced.
        if (!(error instanceof HttpError)) throw error;
        approvalError = error.message;
        await announceAddedPermission(created.request, creator);
      }
    }

    response.status(201).json({ success: true, request: result, deduplicated: false, approvalError });
  }),
);

hrPermissionAdminRouter.post(
  '/permission-requests/:id/approve',
  ...write('hrm.permission.approve'),
  validateBody(permissionDecisionSchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const { note } = request.body as z.infer<typeof permissionDecisionSchema>;
    // Through its workflow (phase 6): their task, or HR's override.
    const step = await decide('permission_request', id, await engineActorFromOffice(request), 'approve', note);
    const decided = (await findPermission(id))!;
    await recordAudit({
      actor: request.actor!,
      action: step.outcome === 'final' ? 'hr_permission_approved' : 'hr_workflow_stage_approved',
      entityType: 'hr_permission_request',
      entityId: id,
      summary: `Approved ${step.outcome === 'final' ? '' : 'a stage of '}permission for ${decided.employeeName} (${slot(decided)})`,
      meta: { note, ...(step.via === 'override' ? { override: true } : {}) },
      ipAddress: clientIp(request),
    });
    response.json({ success: true, request: decided, workflow: { outcome: step.outcome, via: step.via } });
  }),
);

hrPermissionAdminRouter.post(
  '/permission-requests/:id/reject',
  ...write('hrm.permission.approve'),
  validateBody(permissionDecisionSchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const { note } = request.body as z.infer<typeof permissionDecisionSchema>;
    await decide('permission_request', id, await engineActorFromOffice(request), 'reject', note);
    const decided = (await findPermission(id))!;
    await recordAudit({
      actor: request.actor!,
      action: 'hr_permission_rejected',
      entityType: 'hr_permission_request',
      entityId: id,
      summary: `Rejected permission for ${decided.employeeName} (${slot(decided)})`,
      meta: { note },
      ipAddress: clientIp(request),
    });
    response.json({ success: true, request: decided });
  }),
);
