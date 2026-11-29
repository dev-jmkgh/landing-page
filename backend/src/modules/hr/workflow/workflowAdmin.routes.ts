import { Router } from 'express';
import { z } from 'zod';
import { requireActor, requireCsrfForCookieSession } from '../../../middleware/actor';
import { asyncHandler } from '../../../middleware/errorHandler';
import { validateBody, validateQuery } from '../../../middleware/validate';
import { notFound } from '../../../utils/httpError';
import { clientIp } from '../../../utils/request';
import { PERMISSIONS } from '../../accounts/rbac.catalogue';
import { requirePermission } from '../../accounts/rbac.service';
import { recordAudit } from '../../telecalling/activity/activity.repository';
import { pageQuerySchema } from '../hr.schema';
import { TESTABLE_KINDS, listRequestTypes, requestWorkflowLabel } from '../requests/requestTypes';
import {
  DEFAULT_WORKFLOWS,
  requestTypeDefault,
  createDefinition,
  createGroup,
  deleteDefinition,
  deleteGroup,
  findDefinition,
  findGroup,
  listDefinitions,
  listGroups,
  updateDefinition,
  updateGroup,
} from './workflow.definitions';
import {
  APPROVER_KINDS,
  CONDITION_OPERATORS,
  FIELDS_FOR_TYPE,
  REQUEST_TYPE_FIELDS,
  WORKFLOW_TYPES,
  WORKFLOW_TYPE_LABELS,
  builtInLabel,
  createDefinitionSchema,
  definitionsQuerySchema,
  groupSchema,
  updateDefinitionSchema,
  type CreateDefinitionInput,
  type GroupInput,
  type UpdateDefinitionInput,
  type WorkflowType,
} from './workflow.schema';

/** A workflow type's name for the audit trail: "Leave", or the request type's own. */
async function typeLabel(type: WorkflowType): Promise<string> {
  return builtInLabel(type) ?? (await requestWorkflowLabel(type)) ?? 'request';
}

/**
 * Approval workflows and approval groups on the HR office pages (phase 6), mounted at
 * `/api/admin/hr`. Reading needs `hrm.workflows.view`, changing `hrm.workflows.manage`.
 * An edit replaces the workflow and bumps its version; requests already submitted keep the
 * version they were submitted under. Every change is audited.
 */
export const hrWorkflowAdminRouter = Router();

hrWorkflowAdminRouter.use(requireActor);

const write = (permission: string) => [requirePermission(permission), requireCsrfForCookieSession];

const idParam = z.coerce.number().int().positive();
function parseId(value: string | undefined, what: string): number {
  const result = idParam.safeParse(value);
  if (!result.success) throw notFound(`${what} not found.`);
  return result.data;
}

/**
 * What the builder offers: the types, the approver kinds, the fields each type can test, the
 * pools. The types are the built-in kinds, then every request type with approval steps
 * (`request:<id>`, `requestTypeId` set), whose form's numbers, choices and yes/no answers a
 * condition can test (`formFields`, as `form.<key>`).
 */
hrWorkflowAdminRouter.get(
  '/workflows/options',
  requirePermission('hrm.workflows.view'),
  asyncHandler(async (_request, response) => {
    const requestTypes = (await listRequestTypes()).filter((type) => type.needsApproval);
    response.json({
      success: true,
      types: [
        ...WORKFLOW_TYPES.map((type) => ({
          code: type,
          label: WORKFLOW_TYPE_LABELS[type],
          fields: FIELDS_FOR_TYPE[type],
          formFields: [],
          defaultName: DEFAULT_WORKFLOWS[type].name,
          requestTypeId: null,
          isActive: true,
        })),
        ...requestTypes.map((type) => ({
          code: type.workflowType,
          label: type.name,
          fields: REQUEST_TYPE_FIELDS,
          formFields: type.fields
            .filter((field) => TESTABLE_KINDS.includes(field.kind))
            .map((field) => ({ field: `form.${field.key}`, label: field.label, kind: field.kind, options: field.options })),
          defaultName: requestTypeDefault(type.name).name,
          requestTypeId: type.id,
          isActive: type.isActive,
        })),
      ],
      approverKinds: APPROVER_KINDS,
      operators: CONDITION_OPERATORS,
      // The HR permissions a pool can be: whoever holds one may act on the shared task.
      pools: PERMISSIONS.filter((permission) => permission.app === 'hrm').map((permission) => ({
        code: permission.code,
        label: permission.label,
      })),
    });
  }),
);

/** Every workflow, by type: custom ones by priority, then the default. A bounded list. */
hrWorkflowAdminRouter.get(
  '/workflows',
  requirePermission('hrm.workflows.view'),
  validateQuery(definitionsQuerySchema),
  asyncHandler(async (_request, response) => {
    const { workflowType } = response.locals.query as z.infer<typeof definitionsQuerySchema>;
    response.json({ success: true, items: await listDefinitions(workflowType) });
  }),
);

hrWorkflowAdminRouter.get(
  '/workflows/:id',
  requirePermission('hrm.workflows.view'),
  asyncHandler(async (request, response) => {
    const found = await findDefinition(parseId(request.params.id, 'Workflow'));
    if (!found) throw notFound('Workflow not found.');
    response.json({ success: true, workflow: found });
  }),
);

hrWorkflowAdminRouter.post(
  '/workflows',
  ...write('hrm.workflows.manage'),
  validateBody(createDefinitionSchema),
  asyncHandler(async (request, response) => {
    const input = request.body as CreateDefinitionInput;
    const created = await createDefinition(input, request.actor!.name);
    await recordAudit({
      actor: request.actor!,
      action: 'hr_workflow_created',
      entityType: 'wf_definition',
      entityId: created.id,
      summary: `Created the ${await typeLabel(created.workflowType)} workflow "${created.name}"`,
      meta: { workflow: created },
      ipAddress: clientIp(request),
    });
    response.status(201).json({ success: true, workflow: created });
  }),
);

hrWorkflowAdminRouter.put(
  '/workflows/:id',
  ...write('hrm.workflows.manage'),
  validateBody(updateDefinitionSchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id, 'Workflow');
    const before = await findDefinition(id);
    if (!before) throw notFound('Workflow not found.');
    const updated = await updateDefinition(id, request.body as UpdateDefinitionInput, request.actor!.name);
    await recordAudit({
      actor: request.actor!,
      action: 'hr_workflow_updated',
      entityType: 'wf_definition',
      entityId: id,
      summary: `Changed the ${await typeLabel(updated.workflowType)} workflow "${updated.name}" (version ${updated.version})`,
      meta: { before, after: updated },
      ipAddress: clientIp(request),
    });
    response.json({ success: true, workflow: updated });
  }),
);

hrWorkflowAdminRouter.delete(
  '/workflows/:id',
  ...write('hrm.workflows.manage'),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id, 'Workflow');
    const removed = await deleteDefinition(id);
    await recordAudit({
      actor: request.actor!,
      action: 'hr_workflow_deleted',
      entityType: 'wf_definition',
      entityId: id,
      summary: `Deleted the ${await typeLabel(removed.workflowType)} workflow "${removed.name}"`,
      meta: { workflow: removed },
      ipAddress: clientIp(request),
    });
    response.json({ success: true });
  }),
);

/* -------------------------------------------------------------------------- */
/* Approval groups                                                             */
/* -------------------------------------------------------------------------- */

hrWorkflowAdminRouter.get(
  '/approval-groups',
  requirePermission('hrm.workflows.view'),
  validateQuery(pageQuerySchema),
  asyncHandler(async (_request, response) => {
    const paging = response.locals.query as z.infer<typeof pageQuerySchema>;
    response.json({ success: true, ...(await listGroups(paging)) });
  }),
);

hrWorkflowAdminRouter.post(
  '/approval-groups',
  ...write('hrm.workflows.manage'),
  validateBody(groupSchema),
  asyncHandler(async (request, response) => {
    const created = await createGroup(request.body as GroupInput);
    await recordAudit({
      actor: request.actor!,
      action: 'hr_approval_group_created',
      entityType: 'wf_approval_group',
      entityId: created.id,
      summary: `Created approval group "${created.name}" (${created.members.length} members)`,
      meta: { members: created.members.map((member) => member.name) },
      ipAddress: clientIp(request),
    });
    response.status(201).json({ success: true, group: created });
  }),
);

hrWorkflowAdminRouter.put(
  '/approval-groups/:id',
  ...write('hrm.workflows.manage'),
  validateBody(groupSchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id, 'Group');
    const before = await findGroup(id);
    if (!before) throw notFound('Group not found.');
    const updated = await updateGroup(id, request.body as GroupInput);
    await recordAudit({
      actor: request.actor!,
      action: 'hr_approval_group_updated',
      entityType: 'wf_approval_group',
      entityId: id,
      summary: `Changed approval group "${updated.name}"`,
      meta: {
        before: { name: before.name, isActive: before.isActive, members: before.members.map((member) => member.name) },
        after: { name: updated.name, isActive: updated.isActive, members: updated.members.map((member) => member.name) },
      },
      ipAddress: clientIp(request),
    });
    response.json({ success: true, group: updated });
  }),
);

hrWorkflowAdminRouter.delete(
  '/approval-groups/:id',
  ...write('hrm.workflows.manage'),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id, 'Group');
    const removed = await deleteGroup(id);
    await recordAudit({
      actor: request.actor!,
      action: 'hr_approval_group_deleted',
      entityType: 'wf_approval_group',
      entityId: id,
      summary: `Deleted approval group "${removed.name}"`,
      ipAddress: clientIp(request),
    });
    response.json({ success: true });
  }),
);
