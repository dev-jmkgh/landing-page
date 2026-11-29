import { Router } from 'express';
import { z } from 'zod';
import { requireActor, requireCsrfForCookieSession } from '../../../middleware/actor';
import { asyncHandler } from '../../../middleware/errorHandler';
import { validateBody, validateQuery } from '../../../middleware/validate';
import { badRequest, notFound } from '../../../utils/httpError';
import { clientIp } from '../../../utils/request';
import { requirePermission } from '../../accounts/rbac.service';
import { recordAudit } from '../../telecalling/activity/activity.repository';
import { pageQuerySchema } from '../hr.schema';
import { findAccountState, findDepartment, setDepartmentHead } from '../people/people.repository';
import { adminDelegationSchema } from '../workflow/workflow.schema';
import {
  createDelegation,
  directReports,
  findDelegation,
  listDelegations,
  managerChain,
  revokeDelegation,
  searchAccounts,
} from './hierarchy.service';

/**
 * The reporting hierarchy on the HR office pages (phase 5), mounted at `/api/admin/hr`.
 *
 *   reading — `hrm.hierarchy.view`: the org tree a level at a time, one person's chain
 *             upwards, and the stand-ins;
 *   changing — `hrm.hierarchy.manage`: department heads and stand-ins. Every change is
 *             audited. (Who reports to whom is set on the employee record, as before.)
 */
export const hrHierarchyAdminRouter = Router();

hrHierarchyAdminRouter.use(requireActor);

const write = (permission: string) => [requirePermission(permission), requireCsrfForCookieSession];

const idParam = z.coerce.number().int().positive();
function parseId(value: string | undefined, what = 'Record'): number {
  const result = idParam.safeParse(value);
  if (!result.success) throw notFound(`${what} not found.`);
  return result.data;
}

const reportsQuerySchema = pageQuerySchema.extend({
  /** Omitted: the people at the top, who report to nobody. */
  managerId: z.coerce.number().int().positive().optional(),
  q: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((value) => (value ? value : undefined)),
});

/** One level of the org tree: a manager's direct reports, or the top. Each says how many report to them. */
hrHierarchyAdminRouter.get(
  '/hierarchy/reports',
  requirePermission('hrm.hierarchy.view', 'hrm.employees.view'),
  validateQuery(reportsQuerySchema),
  asyncHandler(async (_request, response) => {
    const { managerId, q, page, pageSize } = response.locals.query as z.infer<typeof reportsQuerySchema>;
    response.json({ success: true, managerId: managerId ?? null, ...(await directReports(managerId ?? null, { page, pageSize, q })) });
  }),
);

/** One person's line upwards: their manager, that manager's manager, and so on. */
hrHierarchyAdminRouter.get(
  '/hierarchy/chain/:userId',
  requirePermission('hrm.hierarchy.view', 'hrm.employees.view'),
  asyncHandler(async (request, response) => {
    const userId = parseId(request.params.userId, 'Employee');
    const person = await findAccountState(userId);
    if (!person) throw notFound('Employee not found.');
    // The person too, so a screen opened from a link can name whose line it is.
    response.json({ success: true, userId, person: { userId, name: person.name }, chain: await managerChain(userId) });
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

/** Accounts to choose from — approvers, group members, stand-ins — including HR staff with no HR profile. */
hrHierarchyAdminRouter.get(
  '/hierarchy/people',
  requirePermission('hrm.hierarchy.manage', 'hrm.workflows.manage'),
  validateQuery(peopleQuerySchema),
  asyncHandler(async (_request, response) => {
    const { q, page, pageSize } = response.locals.query as z.infer<typeof peopleQuerySchema>;
    response.json({ success: true, ...(await searchAccounts(q, { page, pageSize })) });
  }),
);

/* -------------------------------------------------------------------------- */
/* Department heads                                                            */
/* -------------------------------------------------------------------------- */

const headSchema = z.object({
  userId: z.coerce.number().int().positive().nullable(),
});

hrHierarchyAdminRouter.put(
  '/departments/:id/head',
  ...write('hrm.hierarchy.manage'),
  validateBody(headSchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id, 'Department');
    const { userId } = request.body as z.infer<typeof headSchema>;
    const before = await findDepartment(id);
    if (!before) throw notFound('Department not found.');

    let headName: string | null = null;
    if (userId !== null) {
      const head = await findAccountState(userId);
      if (!head || head.deleted) throw badRequest('That employee was not found.', { userId: 'Choose another employee.' });
      if (head.approvalStatus !== 'approved') {
        throw badRequest(`${head.name} does not have an approved account yet.`, { userId: 'Choose another employee.' });
      }
      headName = head.name;
    }

    await setDepartmentHead(id, userId);
    await recordAudit({
      actor: request.actor!,
      action: 'hr_department_head_set',
      entityType: 'hr_department',
      entityId: id,
      summary: userId === null ? `Cleared the head of ${before.name}` : `Made ${headName} head of ${before.name}`,
      meta: { before: { headUserId: before.headUserId, headName: before.headName }, after: { headUserId: userId, headName } },
      ipAddress: clientIp(request),
    });
    response.json({ success: true, department: await findDepartment(id) });
  }),
);

/* -------------------------------------------------------------------------- */
/* Stand-ins                                                                   */
/* -------------------------------------------------------------------------- */

const delegationsQuerySchema = pageQuerySchema.extend({
  accountId: z.coerce.number().int().positive().optional(),
  status: z.enum(['current', 'all']).default('current'),
});

hrHierarchyAdminRouter.get(
  '/delegations',
  requirePermission('hrm.hierarchy.view'),
  validateQuery(delegationsQuerySchema),
  asyncHandler(async (_request, response) => {
    const { accountId, status, page, pageSize } = response.locals.query as z.infer<typeof delegationsQuerySchema>;
    response.json({ success: true, ...(await listDelegations({ accountId, status }, { page, pageSize })) });
  }),
);

hrHierarchyAdminRouter.post(
  '/delegations',
  ...write('hrm.hierarchy.manage'),
  validateBody(adminDelegationSchema),
  asyncHandler(async (request, response) => {
    const input = request.body as z.infer<typeof adminDelegationSchema>;
    const created = await createDelegation(input, { accountId: request.accountId ?? null, name: request.actor!.name });
    await recordAudit({
      actor: request.actor!,
      action: 'hr_delegation_created',
      entityType: 'approver_delegation',
      entityId: created.id,
      summary: `${created.delegateName} stands in for ${created.delegatorName}, ${created.startsOn} to ${created.endsOn}`,
      meta: { reason: created.reason },
      ipAddress: clientIp(request),
    });
    response.status(201).json({ success: true, delegation: created });
  }),
);

hrHierarchyAdminRouter.post(
  '/delegations/:id/revoke',
  ...write('hrm.hierarchy.manage'),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id, 'Stand-in');
    if (!(await findDelegation(id))) throw notFound('Stand-in not found.');
    const ended = await revokeDelegation(id, { name: request.actor!.name });
    await recordAudit({
      actor: request.actor!,
      action: 'hr_delegation_revoked',
      entityType: 'approver_delegation',
      entityId: id,
      summary: `Ended ${ended.delegateName} standing in for ${ended.delegatorName}`,
      ipAddress: clientIp(request),
    });
    response.json({ success: true, delegation: ended });
  }),
);
