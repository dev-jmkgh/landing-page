import { ApiError, adminRequest } from './api';
import type { Department, HrPaginated } from './hr';
import { hrQuery } from './hrLeave';

/**
 * Approval workflows, approval groups, the reporting hierarchy and stand-ins
 * (`/api/admin/hr/workflows`, `/approval-groups`, `/hierarchy/*`, `/delegations`,
 * `/departments/:id/head`), and one request's approval progress (`/api/approvals/records`).
 *
 * Mirrored by hand from `backend/src/modules/hr/workflow/workflow.schema.ts` and
 * `backend/src/modules/hr/hierarchy/hierarchy.service.ts`. Every call goes through
 * `adminRequest`, so the cookie session and the CSRF header on writes stay in one place.
 */

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                  */
/* -------------------------------------------------------------------------- */

/** The kinds built into the system. Each request type with approval steps adds `request:<type id>`. */
export const WORKFLOW_TYPES = ['leave', 'wfh', 'field', 'attendance_correction', 'permission'] as const;
export type BuiltInWorkflowType = (typeof WORKFLOW_TYPES)[number];
export type RequestWorkflowType = `request:${number}`;
export type WorkflowType = BuiltInWorkflowType | RequestWorkflowType;

/** The built-in kinds' names; a request type's is its own (`options.types[].label`, `typeLabel`). */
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

export const RECORD_TYPES = ['leave_request', 'regularisation', 'permission_request', 'hr_request'] as const;
export type RecordType = (typeof RECORD_TYPES)[number];

export const APPROVER_KINDS = [
  'reporting_manager',
  'manager_level',
  'department_head',
  'specific',
  'group',
  'permission',
] as const;
export type ApproverKind = (typeof APPROVER_KINDS)[number];

/** Who approves. A `permission` spec is a POOL: anyone holding it shares one task. */
export type ApproverSpec =
  | { kind: 'reporting_manager' }
  | { kind: 'department_head' }
  | { kind: 'manager_level'; level: number }
  | {
      kind: 'specific';
      accountIds: number[];
      /** Returned by the API, never sent: who they are, and whether their account is switched on. */
      people?: NamedPerson[];
    }
  | { kind: 'group'; groupId: number }
  | { kind: 'permission'; code: string };

/** A person a workflow names, as the API returns them. `active: false` — account switched off. */
export type NamedPerson = { accountId: number; name: string; active: boolean };

/** The specs as the API takes them: the names it returned with `specific` are left out. */
export function specsForSaving(specs: ApproverSpec[]): ApproverSpec[] {
  return specs.map((spec) => (spec.kind === 'specific' ? { kind: 'specific', accountIds: spec.accountIds } : spec));
}

export type StageDecision = 'any' | 'all';

export type StageDef = {
  name: string;
  decision: StageDecision;
  approvers: ApproverSpec[];
  /** Hours a task may wait before `escalateTo` is asked as well. Null: never. */
  escalateAfterHours: number | null;
  escalateTo: ApproverSpec[];
  /** Used when `approvers` finds nobody (no manager, no head). */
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

/** A request type's form answer, as a condition tests it: `form.<field key>`. */
export type FormConditionKey = `form.${string}`;
/** Anything a condition can test: a fixed fact, or (on a request type's workflow) a form answer. */
export type ConditionKey = ConditionField | FormConditionKey;

export type ConditionValue = number | string | boolean | Array<number | string>;
export type ConditionDef = { field: ConditionKey; operator: ConditionOperator; value: ConditionValue };

/** A form answer a request type's workflow can test: a number, a choice or a yes/no. */
export type FormConditionField = {
  field: FormConditionKey;
  label: string;
  kind: 'number' | 'choice' | 'yes_no';
  options: string[];
};

export function isFormConditionKey(field: string): field is FormConditionKey {
  return field.startsWith('form.');
}

export const NUMERIC_FIELDS: readonly ConditionField[] = ['days', 'minutes'];
export const BOOLEAN_FIELDS: readonly ConditionField[] = ['half_day', 'created_on_behalf'];

export const CONDITION_FIELD_LABELS: Record<ConditionField, string> = {
  leave_type_id: 'Leave type',
  days: 'Days asked for',
  half_day: 'Half day',
  minutes: 'Minutes asked for',
  department_id: 'Department',
  employment_status: 'Employment status',
  created_on_behalf: 'Raised by HR for the employee',
};

export const CONDITION_OPERATOR_LABELS: Record<ConditionOperator, string> = {
  eq: 'is',
  neq: 'is not',
  in: 'is one of',
  gt: 'is more than',
  gte: 'is at least',
  lt: 'is less than',
  lte: 'is at most',
};

/** The form answer behind `form.<key>`, among the ones a type offers; null for a fixed fact or one no longer asked. */
export function formFieldOf(field: ConditionKey, formFields: readonly FormConditionField[]): FormConditionField | null {
  return isFormConditionKey(field) ? (formFields.find((entry) => entry.field === field) ?? null) : null;
}

/** A yes-or-no fact or answer: tested with "is" yes or no only. */
export function isBooleanCondition(field: ConditionKey, formFields: readonly FormConditionField[] = []): boolean {
  if (isFormConditionKey(field)) return formFieldOf(field, formFields)?.kind === 'yes_no';
  return BOOLEAN_FIELDS.includes(field);
}

/** A number: days, minutes, or a number answer on a request type's form. */
export function isNumericCondition(field: ConditionKey, formFields: readonly FormConditionField[] = []): boolean {
  if (isFormConditionKey(field)) return formFieldOf(field, formFields)?.kind === 'number';
  return NUMERIC_FIELDS.includes(field);
}

/** The operators that make sense for a field — the server refuses the rest. */
export function operatorsFor(field: ConditionKey, formFields: readonly FormConditionField[] = []): ConditionOperator[] {
  if (isBooleanCondition(field, formFields)) return ['eq'];
  if (isNumericCondition(field, formFields)) return ['gt', 'gte', 'lt', 'lte', 'eq', 'neq', 'in'];
  return ['eq', 'neq', 'in'];
}

/** "Amount", "Days asked for"; a form answer no longer asked for says so. */
export function conditionFieldLabel(field: ConditionKey, formFields: readonly FormConditionField[] = []): string {
  if (isFormConditionKey(field)) {
    return formFieldOf(field, formFields)?.label ?? `“${field.slice(5).replace(/_/g, ' ')}” (no longer on the form)`;
  }
  return CONDITION_FIELD_LABELS[field] ?? field;
}

/** The server's limits, said up front in the editor. */
export const WORKFLOW_LIMITS = {
  stages: 6,
  conditions: 10,
  approversPerList: 8,
  peoplePerSpec: 20,
  managerLevels: 5,
  escalateHoursMax: 720,
  groupMembers: 100,
  priorityMax: 1000,
} as const;

/** Who takes a stage when its approvers and its fallback find nobody: HR, for that type. */
export const DEFAULT_POOL: Record<BuiltInWorkflowType, string> = {
  leave: 'hrm.leave.approve',
  wfh: 'hrm.leave.approve',
  field: 'hrm.leave.approve',
  attendance_correction: 'hrm.corrections.approve',
  permission: 'hrm.permission.approve',
};

/** HR's pool for every request type's steps. */
export const REQUEST_TYPE_POOL = 'hrm.requests.approve';

export function defaultPoolFor(type: WorkflowType): string {
  return isBuiltInWorkflowType(type) ? DEFAULT_POOL[type] : REQUEST_TYPE_POOL;
}

/** Longest a stand-in may be named for at once. */
export const MAX_STAND_IN_DAYS = 120;

/* -------------------------------------------------------------------------- */
/* Records                                                                     */
/* -------------------------------------------------------------------------- */

export type WorkflowDefinition = {
  id: number;
  workflowType: WorkflowType;
  name: string;
  description: string | null;
  priority: number;
  /** The catch-all for its type: no conditions, always on, never deleted. */
  isDefault: boolean;
  isActive: boolean;
  version: number;
  conditions: ConditionDef[];
  stages: StageDef[];
  createdByName: string | null;
  updatedByName: string | null;
  updatedAt: string;
};

/** What `PUT /workflows/:id` takes: the whole definition, which it replaces. */
export type WorkflowInput = {
  name: string;
  description: string | null;
  priority: number;
  isActive: boolean;
  conditions: ConditionDef[];
  stages: StageDef[];
};

/** One kind the builder offers: a built-in one, or a request type with approval steps. */
export type WorkflowTypeOption = {
  code: WorkflowType;
  label: string;
  /** The fixed facts its conditions can test. */
  fields: ConditionField[];
  /** A request type's form answers its conditions can test (`form.<key>`); [] for the built-in kinds. */
  formFields: FormConditionField[];
  defaultName: string;
  /** Set for a request type's kind. */
  requestTypeId: number | null;
  /** False when the request type is switched off. Always true for the built-in kinds. */
  isActive: boolean;
};

export type WorkflowOptions = {
  types: WorkflowTypeOption[];
  approverKinds: ApproverKind[];
  operators: ConditionOperator[];
  /** The HR permissions a pool can be. */
  pools: Array<{ code: string; label: string }>;
};

export type ApprovalGroup = {
  id: number;
  name: string;
  description: string | null;
  isActive: boolean;
  members: Array<{ accountId: number; name: string; email: string }>;
  /** Names of the workflows that name this group. */
  usedBy: string[];
};

export type ApprovalGroupInput = {
  name: string;
  description: string | null;
  isActive: boolean;
  memberAccountIds: number[];
};

/** An account to choose — an approver, a group member, a stand-in. HR staff need no HR profile. */
export type AccountChoice = { accountId: number; name: string; email: string; employeeCode: string | null };

/** One person on one level of the org tree. */
export type ReportEntry = {
  userId: number;
  name: string;
  employeeCode: string;
  departmentName: string | null;
  designationName: string | null;
  isActive: boolean;
  directReports: number;
};

export type ReportsPage = HrPaginated<ReportEntry> & { managerId: number | null };

/** One manager above someone, nearest first. */
export type ChainLink = {
  userId: number;
  accountId: number | null;
  name: string;
  employeeCode: string;
  /** Approved, switched on, with a switched-on account: they can act on approvals. */
  usable: boolean;
};

export type DelegationStatus = 'upcoming' | 'active' | 'ended' | 'revoked';

export const DELEGATION_STATUS_LABELS: Record<DelegationStatus, string> = {
  upcoming: 'Starts later',
  active: 'Active',
  ended: 'Finished',
  revoked: 'Ended early',
};

export const DELEGATION_STATUS_TONE: Record<DelegationStatus, 'progress' | 'good' | 'neutral'> = {
  upcoming: 'progress',
  active: 'good',
  ended: 'neutral',
  revoked: 'neutral',
};

export type Delegation = {
  id: number;
  delegatorAccountId: number;
  delegatorName: string;
  delegateAccountId: number;
  delegateName: string;
  startsOn: string;
  endsOn: string;
  reason: string | null;
  status: DelegationStatus;
  createdByName: string | null;
  revokedAt: string | null;
  revokedByName: string | null;
  createdAt: string;
};

export type DelegationInput = {
  delegatorAccountId: number;
  delegateAccountId: number;
  startsOn: string;
  endsOn: string;
  reason?: string | null;
};

/* ---- one request's progress ---- */

export type WorkflowStatus = 'in_progress' | 'approved' | 'rejected' | 'cancelled';
export type StageStatus = 'done' | 'current' | 'waiting' | 'skipped';
export type TaskVia = 'direct' | 'fallback' | 'escalation';

export type WorkflowTaskView = {
  id: number;
  stageNo: number;
  approverLabel: string;
  via: TaskVia;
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
  /** What is being approved: "Leave", or a request type's name. */
  typeLabel: string;
  workflowName: string;
  version: number | null;
  status: WorkflowStatus;
  currentStageNo: number;
  stages: Array<{ stageNo: number; name: string; decision: StageDecision; status: StageStatus }>;
  tasks: WorkflowTaskView[];
  history: WorkflowHistoryEntry[];
  /** Whether the person asking may act now: on their task, outside the workflow, or not at all. */
  canAct: 'task' | 'override' | null;
};

/** What the approve endpoints add: the request is decided (`final`) or still pending. */
export type ApproveWorkflowResult = {
  outcome: 'final' | 'stage' | 'waiting';
  /** On their own task, or outside the workflow. */
  via: 'task' | 'override';
};

/* -------------------------------------------------------------------------- */
/* API                                                                         */
/* -------------------------------------------------------------------------- */

const BASE = '/admin/hr';

type Paging = { page?: number; pageSize?: number };

export const workflowAdminApi = {
  /** What the builder offers: the types and the fields each can test, the approver kinds, the pools. */
  options: (signal?: AbortSignal) =>
    adminRequest<WorkflowOptions>(`${BASE}/workflows/options`, { signal }),

  /** Every workflow, by type: custom ones by priority, then the default. A bounded list. */
  list: (workflowType?: WorkflowType, signal?: AbortSignal) =>
    adminRequest<{ items: WorkflowDefinition[] }>(`${BASE}/workflows${hrQuery({ workflowType })}`, {
      signal,
    }).then((r) => r.items),

  get: (id: number, signal?: AbortSignal) =>
    adminRequest<{ workflow: WorkflowDefinition }>(`${BASE}/workflows/${id}`, { signal }).then((r) => r.workflow),

  create: (body: WorkflowInput & { workflowType: WorkflowType }) =>
    adminRequest<{ workflow: WorkflowDefinition }>(`${BASE}/workflows`, { method: 'POST', body }).then(
      (r) => r.workflow,
    ),

  /** Replaces the whole definition and bumps its version. The type cannot change. */
  update: (id: number, body: WorkflowInput) =>
    adminRequest<{ workflow: WorkflowDefinition }>(`${BASE}/workflows/${id}`, { method: 'PUT', body }).then(
      (r) => r.workflow,
    ),

  remove: (id: number) => adminRequest<{ success: true }>(`${BASE}/workflows/${id}`, { method: 'DELETE' }),

  /* ---- approval groups ---- */
  groups: (query: Paging, signal?: AbortSignal) =>
    adminRequest<HrPaginated<ApprovalGroup>>(`${BASE}/approval-groups${hrQuery(query)}`, { signal }),

  createGroup: (body: ApprovalGroupInput) =>
    adminRequest<{ group: ApprovalGroup }>(`${BASE}/approval-groups`, { method: 'POST', body }).then((r) => r.group),

  updateGroup: (id: number, body: ApprovalGroupInput) =>
    adminRequest<{ group: ApprovalGroup }>(`${BASE}/approval-groups/${id}`, { method: 'PUT', body }).then(
      (r) => r.group,
    ),

  /** 409 `group_in_use` while a workflow names it; the message lists those workflows. */
  removeGroup: (id: number) =>
    adminRequest<{ success: true }>(`${BASE}/approval-groups/${id}`, { method: 'DELETE' }),
};

export const hierarchyAdminApi = {
  /** Switched-on accounts by name, email or code, a page at a time (manage permissions only). */
  people: (query: { q?: string } & Paging, signal?: AbortSignal) =>
    adminRequest<HrPaginated<AccountChoice>>(`${BASE}/hierarchy/people${hrQuery(query)}`, { signal }),

  /** One level of the org tree: a manager's direct reports, or (no manager) the top. */
  reports: (query: { managerId?: number | null; q?: string } & Paging, signal?: AbortSignal) =>
    adminRequest<ReportsPage>(`${BASE}/hierarchy/reports${hrQuery(query)}`, { signal }),

  /** One person (named, so a screen opened from a link can say whose line it is) and their managers, nearest first. */
  chain: (userId: number, signal?: AbortSignal) =>
    adminRequest<{ userId: number; person: { userId: number; name: string }; chain: ChainLink[] }>(
      `${BASE}/hierarchy/chain/${userId}`,
      { signal },
    ),

  /** Names (or, with null, clears) a department's head. */
  setDepartmentHead: (departmentId: number, userId: number | null) =>
    adminRequest<{ department: Department }>(`${BASE}/departments/${departmentId}/head`, {
      method: 'PUT',
      body: { userId },
    }).then((r) => r.department),

  /** Stand-ins, current and upcoming first. `current` leaves out the finished and ended ones. */
  delegations: (
    query: { accountId?: number; status?: 'current' | 'all' } & Paging,
    signal?: AbortSignal,
  ) => {
    // `status` is sent even when it is `all`: `hrQuery` drops `all`, and the server's default is `current`.
    const search = new URLSearchParams({ status: query.status ?? 'current' });
    if (query.accountId) search.set('accountId', String(query.accountId));
    if (query.page) search.set('page', String(query.page));
    if (query.pageSize) search.set('pageSize', String(query.pageSize));
    return adminRequest<HrPaginated<Delegation>>(`${BASE}/delegations?${search}`, { signal });
  },

  /** 400 for oneself, a past start or an end before the start; 409 `delegation_overlap`. */
  createDelegation: (body: DelegationInput) =>
    adminRequest<{ delegation: Delegation }>(`${BASE}/delegations`, { method: 'POST', body }).then(
      (r) => r.delegation,
    ),

  revokeDelegation: (id: number) =>
    adminRequest<{ delegation: Delegation }>(`${BASE}/delegations/${id}/revoke`, { method: 'POST' }).then(
      (r) => r.delegation,
    ),
};

/** One request's approval progress. Not under `/admin/hr`: the approvers' own route. */
export const approvalsApi = {
  record: (recordType: RecordType, recordId: number, signal?: AbortSignal) =>
    adminRequest<{ workflow: WorkflowView | null }>(`/approvals/records/${recordType}/${recordId}`, {
      signal,
    }).then((r) => r.workflow),
};

/* -------------------------------------------------------------------------- */
/* Words                                                                       */
/* -------------------------------------------------------------------------- */

export const APPROVER_KIND_LABELS: Record<ApproverKind, string> = {
  reporting_manager: 'Reporting manager',
  manager_level: 'A manager further up',
  department_head: 'Department head',
  specific: 'Named people',
  group: 'Approval group',
  permission: 'HR pool',
};

/** What each kind means, in the words the editor shows beside it. */
export const APPROVER_KIND_HINTS: Record<ApproverKind, string> = {
  reporting_manager: 'The person the employee reports to.',
  manager_level:
    'A manager higher up the employee’s reporting line: level 1 is their reporting manager, level 2 that manager’s manager, and so on.',
  department_head: 'The head of the employee’s department, as set under Organisation.',
  specific: 'These people by name, whoever the employee is.',
  group: 'Every member of an approval group. Groups are kept on the Approval groups tab.',
  permission:
    'Anyone who holds an HR permission. They share one task: the first of them to act decides for the pool.',
};

/** "Level 2 — their manager's manager". */
export function managerLevelLabel(level: number): string {
  if (level === 1) return 'Reporting manager (level 1)';
  if (level === 2) return 'Manager’s manager (level 2)';
  return `Manager ${level} levels up`;
}

/** A pool's permission as people read it: "Anyone who can approve or reject leave". */
export function poolLabel(label: string): string {
  return `Anyone who can ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

/** What the describe functions need to turn ids into names. */
export type NameLookup = {
  /** A person this screen knows of — from a workflow's `people`, a group, or the picker — or null. */
  person: (accountId: number) => NamedPerson | null;
  group: (groupId: number) => string;
  pool: (code: string) => string;
  department: (id: number) => string;
  leaveType: (id: number) => string;
};

/**
 * One named approver: the name the spec came back with, else one this screen learned, else a
 * plain stand-in. `active: false` — their account is switched off, so they cannot act.
 */
export function namedPerson(
  spec: Extract<ApproverSpec, { kind: 'specific' }>,
  accountId: number,
  names: NameLookup,
): NamedPerson {
  return (
    spec.people?.find((person) => person.accountId === accountId) ??
    names.person(accountId) ?? { accountId, name: `Person #${accountId}`, active: true }
  );
}

/** One approver spec in words. Named people come back one per person. */
export function describeApprover(spec: ApproverSpec, names: NameLookup): string[] {
  switch (spec.kind) {
    case 'reporting_manager':
      return ['Reporting manager'];
    case 'department_head':
      return ['Department head'];
    case 'manager_level':
      return [managerLevelLabel(spec.level)];
    case 'specific':
      return spec.accountIds.map((id) => {
        const person = namedPerson(spec, id, names);
        return person.active ? person.name : `${person.name} (switched off)`;
      });
    case 'group':
      return [`Group: ${names.group(spec.groupId)}`];
    case 'permission':
      return [names.pool(spec.code)];
  }
}

/** A list of approvers in words: "Reporting manager or Asha Rao". */
export function describeApprovers(specs: ApproverSpec[], names: NameLookup, joiner = ' or '): string {
  const parts = specs.flatMap((spec) => describeApprover(spec, names));
  return parts.length === 0 ? 'nobody' : parts.join(joiner);
}

export const EMPLOYMENT_STATUS_WORDS: Record<string, string> = {
  probation: 'On probation',
  active: 'Confirmed',
  notice_period: 'On notice',
  exited: 'Exited',
};

function valueWords(field: ConditionKey, value: number | string | boolean, names: NameLookup): string {
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (isFormConditionKey(field)) {
    // A number answer reads as people write it: 50,000.
    return typeof value === 'number' ? value.toLocaleString('en-IN') : String(value);
  }
  if (field === 'department_id') return names.department(Number(value));
  if (field === 'leave_type_id') return names.leaveType(Number(value));
  if (field === 'employment_status') return EMPLOYMENT_STATUS_WORDS[String(value)] ?? String(value);
  if (field === 'minutes') return `${value} min`;
  return String(value);
}

/**
 * "Days asked for is more than 3", "Department is one of Sales or Operations", and on a request
 * type's workflow "Amount is more than 50,000" or "Urgent is yes". `formFields` names the type's
 * form answers; without them a form answer is named by its key.
 */
export function describeCondition(
  condition: ConditionDef,
  names: NameLookup,
  formFields: readonly FormConditionField[] = [],
): string {
  const label = conditionFieldLabel(condition.field, formFields);
  if (isFormConditionKey(condition.field) && typeof condition.value === 'boolean') {
    return `${label} is ${condition.value ? 'yes' : 'no'}`;
  }
  if (!isFormConditionKey(condition.field) && BOOLEAN_FIELDS.includes(condition.field)) {
    return `${label}: ${condition.value === true ? 'yes' : 'no'}`;
  }
  const operator = CONDITION_OPERATOR_LABELS[condition.operator] ?? condition.operator;
  const value = Array.isArray(condition.value)
    ? condition.value.map((item) => valueWords(condition.field, item, names)).join(' or ')
    : valueWords(condition.field, condition.value as number | string | boolean, names);
  return `${label} ${operator} ${value}`;
}

/* -------------------------------------------------------------------------- */
/* Decisions                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The sentence for a refusal the workflow made, or null when it was something else:
 * "This request is waiting for Asha Rao." (403 `not_your_turn`) or "You cannot decide your
 * own request." (403 `own_request`). Checked before a screen's generic 403 wording, which
 * would otherwise call it a role gate.
 */
export function workflowRefusal(caught: unknown): string | null {
  if (!(caught instanceof ApiError) || caught.status !== 403) return null;
  if (caught.code === 'not_your_turn') {
    const waitingFor = caught.details?.waitingFor;
    const labels = Array.isArray(waitingFor) ? waitingFor.filter((item): item is string => typeof item === 'string') : [];
    if (caught.message) return caught.message;
    return labels.length > 0 ? `This request is waiting for ${labels.join(' or ')}.` : 'This request is not waiting for you.';
  }
  if (caught.code === 'own_request') return caught.message || 'You cannot decide your own request.';
  return null;
}

/** Who a stage is waiting on now, without repeats. */
export function pendingApprovers(view: WorkflowView, stageNo = view.currentStageNo): string[] {
  return [
    ...new Set(
      view.tasks.filter((task) => task.stageNo === stageNo && task.status === 'pending').map((task) => task.approverLabel),
    ),
  ];
}

/**
 * Whether approving now would only pass the current stage — the person acts on their own
 * task, and either more stages follow or others at this stage must approve too. Null view
 * (not loaded, or none): unknown, so false.
 */
export function approvesOnlyAStage(view: WorkflowView | null | undefined): boolean {
  if (!view || view.status !== 'in_progress' || view.canAct !== 'task') return false;
  if (view.currentStageNo < view.stages.length) return true;
  const stage = view.stages.find((entry) => entry.stageNo === view.currentStageNo);
  const pending = view.tasks.filter((task) => task.stageNo === view.currentStageNo && task.status === 'pending');
  return stage?.decision === 'all' && pending.length > 1;
}

/**
 * The sentence after an approval that did not decide the request: it passed one stage, or
 * one of several who must all approve. The request is still pending.
 */
export function partialApprovalMessage(outcome: 'stage' | 'waiting', view: WorkflowView | null): string {
  if (!view) return 'Approved for this stage; it now waits for the next approver.';
  const stage = view.stages.find((entry) => entry.stageNo === view.currentStageNo);
  const waiting = pendingApprovers(view);
  if (outcome === 'waiting') {
    return `Approved for this stage; still waiting for ${
      waiting.length > 0 ? waiting.join(' and ') : 'the other approvers'
    } at “${stage?.name ?? 'this stage'}”.`;
  }
  return `Approved for this stage; now waiting for “${stage?.name ?? 'the next stage'}”${
    waiting.length > 0 ? ` (${waiting.join(' or ')})` : ''
  }.`;
}

/** After an approve call: the partial-approval sentence, with the progress fetched to name who is next. */
export async function describePartialApproval(
  recordType: RecordType,
  recordId: number,
  outcome: 'stage' | 'waiting',
): Promise<string> {
  const view = await approvalsApi.record(recordType, recordId).catch(() => null);
  return partialApprovalMessage(outcome, view);
}
