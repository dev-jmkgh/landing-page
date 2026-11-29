import { z } from 'zod';
import { PERMISSION_CODES } from '../../accounts/rbac.catalogue';
import { pageQuerySchema } from '../hr.schema';

/**
 * Approval workflows (migration 045, phase 6 of docs/unified-platform.md): the shapes.
 *
 * A WORKFLOW TYPE is what is being approved; a RECORD TYPE is the table it lives in.
 * Leave, work from home and field work are all `hr_leave_requests` rows, told apart by
 * their leave type's kind, and each has its own workflow.
 *
 * HR REQUEST TYPES (migration 046) are workflow types too, one each: `request:<type id>`.
 * A request of a type with approval steps is an `hr_requests` row that starts `pending`;
 * a type without steps never reaches the engine — it is a conversation HR answers.
 */

/** The kinds built into the system. Request types add `request:<id>` at run time. */
export const WORKFLOW_TYPES = ['leave', 'wfh', 'field', 'attendance_correction', 'permission'] as const;
export type BuiltInWorkflowType = (typeof WORKFLOW_TYPES)[number];
export type RequestWorkflowType = `request:${number}`;
export type WorkflowType = BuiltInWorkflowType | RequestWorkflowType;

export const RECORD_TYPES = ['leave_request', 'regularisation', 'permission_request', 'hr_request'] as const;
export type RecordType = (typeof RECORD_TYPES)[number];

export const WORKFLOW_TYPE_LABELS: Record<BuiltInWorkflowType, string> = {
  leave: 'Leave',
  wfh: 'Work from home',
  field: 'Field work',
  attendance_correction: 'Attendance correction',
  permission: 'Permission',
};

export function isBuiltInWorkflowType(type: string): type is BuiltInWorkflowType {
  return (WORKFLOW_TYPES as readonly string[]).includes(type);
}

export function isRequestWorkflowType(type: string): type is RequestWorkflowType {
  return /^request:\d{1,9}$/.test(type);
}

/** A built-in kind's name; a request type's comes from its row (`RecordInfo.typeLabel`). */
export function builtInLabel(type: WorkflowType): string | null {
  return isBuiltInWorkflowType(type) ? WORKFLOW_TYPE_LABELS[type] : null;
}

/** Any workflow type, as the API accepts it. */
export const workflowTypeSchema = z
  .string()
  .refine((value) => isBuiltInWorkflowType(value) || isRequestWorkflowType(value), 'Choose what the workflow approves.')
  .transform((value) => value as WorkflowType);

export const APPROVER_KINDS = [
  'reporting_manager',
  'manager_level',
  'department_head',
  'specific',
  'group',
  'permission',
] as const;
export type ApproverKind = (typeof APPROVER_KINDS)[number];

/**
 * Who approves. `ref` by kind:
 *   reporting_manager, department_head — none
 *   manager_level — { level: 2 } (1 is the reporting manager)
 *   specific — { accountIds: [..] }
 *   group — { groupId }
 *   permission — { code } — a POOL: anyone holding it, one task they share
 */
export type ApproverSpec =
  | { kind: 'reporting_manager' | 'department_head' }
  | { kind: 'manager_level'; level: number }
  | {
      kind: 'specific';
      accountIds: number[];
      /** On what the API returns: who they are (`active: false` — their account is switched off). Ignored on input. */
      people?: Array<{ accountId: number; name: string; active: boolean }>;
    }
  | { kind: 'group'; groupId: number }
  | { kind: 'permission'; code: string };

export type StageDef = {
  name: string;
  decision: 'any' | 'all';
  approvers: ApproverSpec[];
  /** Hours a task may wait before it is escalated to `escalateTo`. Null: never. */
  escalateAfterHours: number | null;
  escalateTo: ApproverSpec[];
  /** Used when `approvers` resolves to nobody (no manager, no head). */
  fallback: ApproverSpec[];
};

export const CONDITION_FIELDS = [
  'leave_type_id',
  'days',
  'half_day',
  'minutes',
  'department_id',
  'employment_status',
  'created_on_behalf',
] as const;
export type ConditionField = (typeof CONDITION_FIELDS)[number];

export const CONDITION_OPERATORS = ['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte'] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

/**
 * A condition tests one of the fixed facts, or — on a request type's workflow — one of the
 * type's form answers, `form.<key>` (a number, a choice or a yes/no).
 */
export type ConditionDef = { field: ConditionField | `form.${string}`; operator: ConditionOperator; value: unknown };

export const FORM_FIELD_PATTERN = /^form\.[a-z][a-z0-9_]{0,33}$/;

/** Which condition fields a workflow type can test. */
export const FIELDS_FOR_TYPE: Record<BuiltInWorkflowType, readonly ConditionField[]> = {
  leave: ['leave_type_id', 'days', 'half_day', 'department_id', 'employment_status', 'created_on_behalf'],
  wfh: ['days', 'half_day', 'department_id', 'employment_status', 'created_on_behalf'],
  field: ['days', 'half_day', 'department_id', 'employment_status', 'created_on_behalf'],
  attendance_correction: ['department_id', 'employment_status', 'created_on_behalf'],
  permission: ['minutes', 'department_id', 'employment_status', 'created_on_behalf'],
};

/** A request type's fixed facts; its form's testable answers come on top. */
export const REQUEST_TYPE_FIELDS: readonly ConditionField[] = ['department_id', 'employment_status', 'created_on_behalf'];

export function fieldsForType(type: WorkflowType): readonly ConditionField[] {
  return isBuiltInWorkflowType(type) ? FIELDS_FOR_TYPE[type] : REQUEST_TYPE_FIELDS;
}

/** The kind of each testable form answer of a request type, for checking its conditions. */
export type FormFieldKinds = ReadonlyMap<string, { kind: 'number' | 'choice' | 'yes_no'; options: string[] }>;

const NUMERIC_FIELDS: readonly ConditionField[] = ['days', 'minutes'];
const BOOLEAN_FIELDS: readonly ConditionField[] = ['half_day', 'created_on_behalf'];

/** The workflow as frozen on an instance. */
export type DefinitionSnapshot = {
  id: number | null;
  name: string;
  version: number;
  stages: StageDef[];
};

export type WorkflowDefinition = {
  id: number;
  workflowType: WorkflowType;
  name: string;
  description: string | null;
  priority: number;
  isDefault: boolean;
  isActive: boolean;
  version: number;
  conditions: ConditionDef[];
  stages: StageDef[];
  createdByName: string | null;
  updatedByName: string | null;
  updatedAt: string;
};

/* -------------------------------------------------------------------------- */
/* Validation for the builder                                                  */
/* -------------------------------------------------------------------------- */

const accountIds = z.array(z.coerce.number().int().positive()).min(1, 'Choose at least one person.').max(20);

export const approverSpecSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reporting_manager') }),
  z.object({ kind: z.literal('department_head') }),
  z.object({ kind: z.literal('manager_level'), level: z.coerce.number().int().min(1, 'Use level 1 to 5.').max(5, 'Use level 1 to 5.') }),
  z.object({ kind: z.literal('specific'), accountIds }),
  z.object({ kind: z.literal('group'), groupId: z.coerce.number().int().positive('Choose a group.') }),
  z.object({
    kind: z.literal('permission'),
    code: z
      .string()
      .refine((code) => code.startsWith('hrm.') && PERMISSION_CODES.has(code), 'Choose an HR permission from the list.'),
  }),
]);

export const stageSchema = z.object({
  name: z.string().trim().min(2, 'Name the stage.').max(120),
  decision: z.enum(['any', 'all']).default('any'),
  approvers: z.array(approverSpecSchema).min(1, 'Choose who approves this stage.').max(8),
  escalateAfterHours: z.coerce.number().int().min(1).max(720).nullish().transform((value) => value ?? null),
  escalateTo: z.array(approverSpecSchema).max(8).default([]),
  fallback: z.array(approverSpecSchema).max(8).default([]),
});

export const conditionSchema = z.object({
  field: z.union([
    z.enum(CONDITION_FIELDS),
    z.string().regex(FORM_FIELD_PATTERN, 'Choose what to test.').transform((value) => value as `form.${string}`),
  ]),
  operator: z.enum(CONDITION_OPERATORS),
  value: z.union([z.number(), z.string(), z.boolean(), z.array(z.union([z.number(), z.string()])).max(50)]),
});

const definitionBody = z.object({
  name: z.string().trim().min(3, 'Name the workflow.').max(120),
  description: z
    .string()
    .trim()
    .max(300)
    .nullish()
    .transform((value) => (value ? value : null)),
  priority: z.coerce.number().int().min(0).max(1000).default(10),
  isActive: z.boolean().default(true),
  conditions: z.array(conditionSchema).max(10).default([]),
  stages: z.array(stageSchema).min(1, 'A workflow needs at least one stage.').max(6, 'At most 6 stages.'),
});

/**
 * Checks a condition makes sense for its field: a number for days, a list for `in`… A form
 * answer is checked against `formFields` when given (the service has the type's form; the
 * request body's own validation does not, and leaves that to it).
 */
function conditionProblem(
  type: WorkflowType,
  condition: z.infer<typeof conditionSchema>,
  formFields?: FormFieldKinds,
): string | null {
  const label = builtInLabel(type) ?? 'This request type’s';
  if (condition.field.startsWith('form.')) {
    if (isBuiltInWorkflowType(type)) return `A ${label} workflow cannot test a form answer.`;
    if (!formFields) return null;
    const field = formFields.get(condition.field.slice(5));
    if (!field) return 'A condition tests an answer this request type’s form no longer asks for.';
    if (field.kind === 'yes_no') {
      return condition.operator === 'eq' && typeof condition.value === 'boolean' ? null : 'A yes/no answer is tested with yes or no.';
    }
    if (field.kind === 'choice') {
      const values = Array.isArray(condition.value) ? condition.value : [condition.value];
      if (!['eq', 'neq', 'in'].includes(condition.operator)) return 'A choice is tested with "is", "is not" or "is one of".';
      if (condition.operator === 'in' && (!Array.isArray(condition.value) || condition.value.length === 0)) {
        return 'Give a list of values for "is one of".';
      }
      return values.every((value) => field.options.includes(String(value))) ? null : 'Choose from the field’s own options.';
    }
    if (condition.operator === 'in') {
      return Array.isArray(condition.value) && condition.value.length > 0 ? null : 'Give a list of values for "is one of".';
    }
    return typeof condition.value === 'number' ? null : 'This answer is a number.';
  }
  const field = condition.field as ConditionField;
  if (!fieldsForType(type).includes(field)) return `A ${label} workflow cannot test ${condition.field}.`;
  const numeric = NUMERIC_FIELDS.includes(field);
  const boolean = BOOLEAN_FIELDS.includes(field);
  if (boolean) {
    if (condition.operator !== 'eq' || typeof condition.value !== 'boolean') return `${condition.field} is yes or no.`;
    return null;
  }
  if (condition.operator === 'in') {
    return Array.isArray(condition.value) && condition.value.length > 0 ? null : 'Give a list of values for "is one of".';
  }
  if (['gt', 'gte', 'lt', 'lte'].includes(condition.operator)) {
    return numeric && typeof condition.value === 'number' ? null : `Only a number can be compared with ${condition.operator}.`;
  }
  if (Array.isArray(condition.value)) return 'Use "is one of" for a list.';
  if (numeric && typeof condition.value !== 'number') return `${condition.field} is a number.`;
  return null;
}

export const createDefinitionSchema = definitionBody
  .extend({ workflowType: workflowTypeSchema })
  .superRefine((value, context) => {
    value.conditions.forEach((condition, index) => {
      const problem = conditionProblem(value.workflowType, condition);
      if (problem) context.addIssue({ code: z.ZodIssueCode.custom, path: ['conditions', index], message: problem });
    });
  });
export type CreateDefinitionInput = z.infer<typeof createDefinitionSchema>;

/** An edit replaces the whole definition (and bumps its version); the type cannot change. */
export const updateDefinitionSchema = definitionBody;
export type UpdateDefinitionInput = z.infer<typeof updateDefinitionSchema>;

export function conditionProblems(type: WorkflowType, conditions: ConditionDef[], formFields?: FormFieldKinds): string[] {
  return conditions
    .map((condition) => conditionProblem(type, condition as z.infer<typeof conditionSchema>, formFields))
    .filter((problem): problem is string => problem !== null);
}

export const definitionsQuerySchema = z.object({ workflowType: workflowTypeSchema.optional() });

export const groupSchema = z.object({
  name: z.string().trim().min(2, 'Name the group.').max(120),
  description: z
    .string()
    .trim()
    .max(300)
    .nullish()
    .transform((value) => (value ? value : null)),
  isActive: z.boolean().default(true),
  memberAccountIds: z.array(z.coerce.number().int().positive()).max(100).default([]),
});
export type GroupInput = z.infer<typeof groupSchema>;

/** `workflowType`: one kind, one request type (`request:12`), or `request` — every request type. */
export const inboxQuerySchema = pageQuerySchema.extend({
  workflowType: z
    .string()
    .refine((value) => value === 'request' || isBuiltInWorkflowType(value) || isRequestWorkflowType(value), 'Choose a kind of request.')
    .transform((value) => value as WorkflowType | 'request')
    .optional(),
});

export const taskDecisionSchema = z.object({
  note: z
    .string()
    .trim()
    .max(500, 'Keep the note to 500 characters or fewer.')
    .nullish()
    .transform((value) => (value && value.length > 0 ? value : null)),
});

export const delegationSchema = z.object({
  delegateAccountId: z.coerce.number({ invalid_type_error: 'Choose a stand-in.' }).int().positive('Choose a stand-in.'),
  startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.'),
  endsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.'),
  reason: z
    .string()
    .trim()
    .max(300)
    .nullish()
    .transform((value) => (value ? value : null)),
});

export const adminDelegationSchema = delegationSchema.extend({
  delegatorAccountId: z.coerce.number({ invalid_type_error: 'Choose whose approvals are handed over.' }).int().positive(),
});

/* -------------------------------------------------------------------------- */
/* What the inbox and the history return                                       */
/* -------------------------------------------------------------------------- */

export type InboxTask = {
  taskId: number;
  instanceId: number;
  recordType: RecordType;
  recordId: number;
  workflowType: WorkflowType;
  /** What is being approved, for people: "Leave", or a request type's name ("Salary advance"). */
  typeLabel: string;
  workflowName: string;
  stageNo: number;
  stageCount: number;
  stageName: string;
  subject: { userId: number; name: string; employeeCode: string };
  /** "3 Dec 2026 · 1 day", "10:00–12:00 on 3 Dec 2026", "Correction for 2 Dec 2026". */
  summary: string;
  /** The employee's reason, in their words. */
  requestReason: string | null;
  /** What else the approver needs: a correction's asked-for times, a half day… */
  details: Array<{ label: string; value: string }>;
  /** Why this is in the inbox: their own task, a pool they belong to, or as a stand-in. */
  reason: 'assigned' | 'pool' | 'stand_in';
  standInFor: string | null;
  via: 'direct' | 'fallback' | 'escalation';
  dueAt: string | null;
  createdAt: string;
};

export type WorkflowTaskView = {
  id: number;
  stageNo: number;
  approverLabel: string;
  via: 'direct' | 'fallback' | 'escalation';
  status: 'pending' | 'approved' | 'rejected' | 'skipped';
  dueAt: string | null;
  actedAt: string | null;
  actedByName: string | null;
  comment: string | null;
};

export type WorkflowHistoryEntry = {
  id: number;
  stageNo: number | null;
  action: string;
  actorName: string | null;
  comment: string | null;
  meta: Record<string, unknown> | null;
  createdAt: string;
};

export type WorkflowView = {
  instanceId: number;
  recordType: RecordType;
  recordId: number;
  workflowType: WorkflowType;
  typeLabel: string;
  workflowName: string;
  version: number | null;
  status: 'in_progress' | 'approved' | 'rejected' | 'cancelled';
  currentStageNo: number;
  stages: Array<{ stageNo: number; name: string; decision: 'any' | 'all'; status: 'done' | 'current' | 'waiting' | 'skipped' }>;
  tasks: WorkflowTaskView[];
  history: WorkflowHistoryEntry[];
  /** Whether the person asking may act on it now, and how. */
  canAct: 'task' | 'override' | null;
};
