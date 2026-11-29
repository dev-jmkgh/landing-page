import type { PoolConnection } from 'mysql2/promise';
import { execute, query, queryOne, withTransaction, type ResultSetHeader, type RowDataPacket } from '../../../db/pool';
import { badRequest, conflict, notFound } from '../../../utils/httpError';
import { logger } from '../../../utils/logger';
import type { Page } from '../hr.schema';
import {
  REQUEST_APPROVE_PERMISSION,
  TESTABLE_KINDS,
  findRequestType,
  requestTypeIdOf,
  type RequestType,
} from '../requests/requestTypes';
import {
  WORKFLOW_TYPES,
  conditionProblems,
  isBuiltInWorkflowType,
  type ApproverSpec,
  type BuiltInWorkflowType,
  type ConditionDef,
  type CreateDefinitionInput,
  type DefinitionSnapshot,
  type FormFieldKinds,
  type GroupInput,
  type StageDef,
  type UpdateDefinitionInput,
  type WorkflowDefinition,
  type WorkflowType,
} from './workflow.schema';

/**
 * Workflow definitions and approval groups: storage, the defaults, and choosing the one
 * that applies to a request.
 *
 * THE DEFAULTS REPRODUCE THE RULES THAT WERE IN CODE, so turning the engine on changed
 * nothing:
 *
 *   leave                  HR — anyone holding `hrm.leave.approve` (the website)
 *   wfh, field             the reporting manager, or the HR app's hr_admin (`hrm.team.view_all`,
 *                          who decided for everyone); nobody → HR
 *   attendance_correction  the same, falling back to `hrm.corrections.approve`
 *   permission             HR — `hrm.permission.approve`
 *
 * and HR's power to decide anything at any time is the `hrm.workflows.override` permission
 * (office admins, by default). The defaults are written by the application the first time
 * the engine is used, like the permission catalogue.
 */

type DefaultDef = { name: string; description: string; stages: StageDef[] };

const stage = (name: string, approvers: ApproverSpec[], fallback: ApproverSpec[] = []): StageDef => ({
  name,
  decision: 'any',
  approvers,
  escalateAfterHours: null,
  escalateTo: [],
  fallback,
});

export const DEFAULT_WORKFLOWS: Record<BuiltInWorkflowType, DefaultDef> = {
  leave: {
    name: 'Leave — HR decides',
    description: 'Every leave request goes to HR.',
    stages: [stage('HR', [{ kind: 'permission', code: 'hrm.leave.approve' }])],
  },
  wfh: {
    name: 'Work from home — reporting manager',
    description: 'The reporting manager decides; HR when there is none.',
    stages: [
      stage(
        'Reporting manager',
        [{ kind: 'reporting_manager' }, { kind: 'permission', code: 'hrm.team.view_all' }],
        [{ kind: 'permission', code: 'hrm.leave.approve' }],
      ),
    ],
  },
  field: {
    name: 'Field work — reporting manager',
    description: 'The reporting manager decides; HR when there is none.',
    stages: [
      stage(
        'Reporting manager',
        [{ kind: 'reporting_manager' }, { kind: 'permission', code: 'hrm.team.view_all' }],
        [{ kind: 'permission', code: 'hrm.leave.approve' }],
      ),
    ],
  },
  attendance_correction: {
    name: 'Attendance correction — reporting manager',
    description: 'The reporting manager decides; HR when there is none.',
    stages: [
      stage(
        'Reporting manager',
        [{ kind: 'reporting_manager' }, { kind: 'permission', code: 'hrm.team.view_all' }],
        [{ kind: 'permission', code: 'hrm.corrections.approve' }],
      ),
    ],
  },
  permission: {
    name: 'Permission — HR decides',
    description: 'Every permission request goes to HR.',
    stages: [stage('HR', [{ kind: 'permission', code: 'hrm.permission.approve' }])],
  },
};

/**
 * A request type's first workflow, written when it is given approval steps: the reporting
 * manager decides, HR when there is none. HR then builds the real steps on HR → Workflows.
 */
export function requestTypeDefault(typeName: string): DefaultDef {
  return {
    name: `${typeName} — reporting manager`,
    description: 'The reporting manager decides; HR when there is none.',
    stages: [stage('Reporting manager', [{ kind: 'reporting_manager' }], [{ kind: 'permission', code: REQUEST_APPROVE_PERMISSION }])],
  };
}

/** The code's own default for any workflow type: what applies if the stored default is missing. */
export function defaultFor(type: WorkflowType, typeName = 'Request'): DefaultDef {
  return isBuiltInWorkflowType(type) ? DEFAULT_WORKFLOWS[type] : requestTypeDefault(typeName);
}

/** The permission that lets someone decide a request of this type outside its workflow, besides `hrm.workflows.override`. */
export const OVERRIDE_PERMISSION = 'hrm.workflows.override';

/* -------------------------------------------------------------------------- */
/* Rows                                                                        */
/* -------------------------------------------------------------------------- */

interface DefinitionRow extends RowDataPacket {
  id: number;
  workflow_type: WorkflowType;
  name: string;
  description: string | null;
  priority: number;
  is_default: number;
  is_active: number;
  version: number;
  created_by_name: string | null;
  updated_by_name: string | null;
  updated_at: Date | string;
}

interface StageRow extends RowDataPacket {
  id: number;
  definition_id: number;
  stage_no: number;
  name: string;
  decision: 'any' | 'all';
  escalate_after_hours: number | null;
}

interface ApproverRow extends RowDataPacket {
  stage_id: number;
  purpose: 'approver' | 'escalation' | 'fallback';
  kind: ApproverSpec['kind'];
  ref: unknown;
}

function parseJson(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return value as Record<string, unknown>;
}

function toSpec(row: ApproverRow): ApproverSpec {
  const ref = parseJson(row.ref) ?? {};
  switch (row.kind) {
    case 'manager_level':
      return { kind: 'manager_level', level: Number(ref.level ?? 1) };
    case 'specific':
      return { kind: 'specific', accountIds: Array.isArray(ref.accountIds) ? ref.accountIds.map(Number) : [] };
    case 'group':
      return { kind: 'group', groupId: Number(ref.groupId ?? 0) };
    case 'permission':
      return { kind: 'permission', code: String(ref.code ?? '') };
    default:
      return { kind: row.kind };
  }
}

function refOf(spec: ApproverSpec): string | null {
  switch (spec.kind) {
    case 'manager_level':
      return JSON.stringify({ level: spec.level });
    case 'specific':
      return JSON.stringify({ accountIds: spec.accountIds });
    case 'group':
      return JSON.stringify({ groupId: spec.groupId });
    case 'permission':
      return JSON.stringify({ code: spec.code });
    default:
      return null;
  }
}

/** Names for the named approvers in a set of definitions, so a screen can show who they are. */
async function withPeopleNames(definitions: WorkflowDefinition[]): Promise<WorkflowDefinition[]> {
  const ids = new Set<number>();
  for (const definition of definitions) {
    for (const stageDef of definition.stages) {
      for (const spec of [...stageDef.approvers, ...stageDef.escalateTo, ...stageDef.fallback]) {
        if (spec.kind === 'specific') spec.accountIds.forEach((id) => ids.add(id));
      }
    }
  }
  if (ids.size === 0) return definitions;
  const list = [...ids];
  const rows = await query<RowDataPacket & { id: number; name: string; status: string }>(
    `SELECT id, name, status FROM accounts WHERE id IN (${list.map(() => '?').join(',')})`,
    list,
  );
  const names = new Map(rows.map((row) => [Number(row.id), { name: row.name, active: row.status === 'active' }]));
  const name = (spec: ApproverSpec): ApproverSpec =>
    spec.kind === 'specific'
      ? {
          ...spec,
          people: spec.accountIds.map((accountId) => ({
            accountId,
            name: names.get(accountId)?.name ?? 'A removed account',
            active: names.get(accountId)?.active ?? false,
          })),
        }
      : spec;
  return definitions.map((definition) => ({
    ...definition,
    stages: definition.stages.map((stageDef) => ({
      ...stageDef,
      approvers: stageDef.approvers.map(name),
      escalateTo: stageDef.escalateTo.map(name),
      fallback: stageDef.fallback.map(name),
    })),
  }));
}

async function assemble(rows: DefinitionRow[]): Promise<WorkflowDefinition[]> {
  return withPeopleNames(await assembleBare(rows));
}

async function assembleBare(rows: DefinitionRow[]): Promise<WorkflowDefinition[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const marks = ids.map(() => '?').join(',');
  const [conditions, stages] = await Promise.all([
    query<RowDataPacket & { definition_id: number; field: string; operator: string; value: unknown }>(
      `SELECT definition_id, field, operator, value FROM wf_conditions WHERE definition_id IN (${marks}) ORDER BY id`,
      ids,
    ),
    query<StageRow>(`SELECT * FROM wf_stages WHERE definition_id IN (${marks}) ORDER BY definition_id, stage_no`, ids),
  ]);
  const stageIds = stages.map((row) => row.id);
  const approvers =
    stageIds.length > 0
      ? await query<ApproverRow>(
          `SELECT stage_id, purpose, kind, ref FROM wf_stage_approvers
            WHERE stage_id IN (${stageIds.map(() => '?').join(',')}) ORDER BY stage_id, purpose, sort_order, id`,
          stageIds,
        )
      : [];

  return rows.map((row) => ({
    id: row.id,
    workflowType: row.workflow_type,
    name: row.name,
    description: row.description,
    priority: Number(row.priority),
    isDefault: Number(row.is_default) === 1,
    isActive: Number(row.is_active) === 1,
    version: Number(row.version),
    conditions: conditions
      .filter((condition) => condition.definition_id === row.id)
      .map((condition) => {
        const raw = condition.value;
        let value: unknown = raw;
        if (typeof raw === 'string') {
          try {
            value = JSON.parse(raw);
          } catch {
            value = raw;
          }
        }
        return { field: condition.field, operator: condition.operator, value } as ConditionDef;
      }),
    stages: stages
      .filter((stageRow) => stageRow.definition_id === row.id)
      .map((stageRow) => {
        const mine = approvers.filter((approver) => approver.stage_id === stageRow.id);
        return {
          name: stageRow.name,
          decision: stageRow.decision,
          escalateAfterHours: stageRow.escalate_after_hours === null ? null : Number(stageRow.escalate_after_hours),
          approvers: mine.filter((approver) => approver.purpose === 'approver').map(toSpec),
          escalateTo: mine.filter((approver) => approver.purpose === 'escalation').map(toSpec),
          fallback: mine.filter((approver) => approver.purpose === 'fallback').map(toSpec),
        };
      }),
    createdByName: row.created_by_name,
    updatedByName: row.updated_by_name,
    updatedAt: new Date(row.updated_at).toISOString(),
  }));
}

/* -------------------------------------------------------------------------- */
/* Writing                                                                     */
/* -------------------------------------------------------------------------- */

async function writeChildren(
  connection: PoolConnection,
  definitionId: number,
  conditions: ConditionDef[],
  stages: StageDef[],
): Promise<void> {
  // An edit replaces the whole definition: the children are rewritten, not patched.
  await connection.execute('DELETE FROM wf_conditions WHERE definition_id = ?', [definitionId]);
  await connection.execute('DELETE FROM wf_stages WHERE definition_id = ?', [definitionId]);
  for (const condition of conditions) {
    await connection.execute('INSERT INTO wf_conditions (definition_id, field, operator, value) VALUES (?, ?, ?, ?)', [
      definitionId,
      condition.field,
      condition.operator,
      JSON.stringify(condition.value),
    ]);
  }
  let stageNo = 0;
  for (const stageDef of stages) {
    stageNo += 1;
    const [inserted] = await connection.execute<ResultSetHeader>(
      'INSERT INTO wf_stages (definition_id, stage_no, name, decision, escalate_after_hours) VALUES (?, ?, ?, ?, ?)',
      [definitionId, stageNo, stageDef.name, stageDef.decision, stageDef.escalateAfterHours],
    );
    const groups: Array<['approver' | 'escalation' | 'fallback', ApproverSpec[]]> = [
      ['approver', stageDef.approvers],
      ['escalation', stageDef.escalateTo],
      ['fallback', stageDef.fallback],
    ];
    for (const [purpose, specs] of groups) {
      let order = 0;
      for (const spec of specs) {
        order += 1;
        await connection.execute(
          'INSERT INTO wf_stage_approvers (stage_id, purpose, kind, ref, sort_order) VALUES (?, ?, ?, ?, ?)',
          [inserted.insertId, purpose, spec.kind, refOf(spec), order],
        );
      }
    }
  }
}

let defaultsReady: Promise<void> | null = null;

/** Writes one type's default workflow. A concurrent writer's default stands. */
async function writeDefault(type: WorkflowType, def: DefaultDef): Promise<void> {
  try {
    await withTransaction(async (connection) => {
      const [inserted] = await connection.execute<ResultSetHeader>(
        `INSERT INTO wf_definitions (workflow_type, name, description, priority, is_default, is_active, created_by_name)
         VALUES (?, ?, ?, 0, 1, 1, 'System')`,
        [type, def.name, def.description],
      );
      await writeChildren(connection, inserted.insertId, [], def.stages);
    });
    logger.info('Default approval workflow written', { type });
  } catch (error) {
    // Another process wrote it first: the unique default key is the last word.
    if ((error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error;
  }
}

/**
 * Writes the default workflow for every type that has none, once per process: the built-in
 * kinds, and every request type with approval steps (a type given steps later is written
 * then, by `ensureRequestTypeDefault`).
 */
export function ensureDefaultWorkflows(): Promise<void> {
  if (!defaultsReady) {
    defaultsReady = (async () => {
      const existing = await query<RowDataPacket & { workflow_type: string }>(
        'SELECT workflow_type FROM wf_definitions WHERE is_default = 1',
      );
      const have = new Set(existing.map((row) => row.workflow_type));
      for (const type of WORKFLOW_TYPES) {
        if (!have.has(type)) await writeDefault(type, DEFAULT_WORKFLOWS[type]);
      }
      const requestTypes = await query<RowDataPacket & { id: number; name: string }>(
        'SELECT id, name FROM hr_request_types WHERE needs_approval = 1',
      );
      for (const row of requestTypes) {
        const type = `request:${Number(row.id)}` as const;
        if (!have.has(type)) await writeDefault(type, requestTypeDefault(row.name));
      }
    })().catch((error) => {
      defaultsReady = null;
      throw error;
    });
  }
  return defaultsReady;
}

/** A request type just given approval steps: its default workflow, if it has none yet. */
export async function ensureRequestTypeDefault(type: RequestType): Promise<void> {
  const existing = await queryOne<RowDataPacket & { id: number }>(
    'SELECT id FROM wf_definitions WHERE workflow_type = ? AND is_default = 1 LIMIT 1',
    [type.workflowType],
  );
  if (!existing) await writeDefault(type.workflowType, requestTypeDefault(type.name));
}

/** A request type's testable answers, for checking the conditions of its workflows. */
async function formFieldKindsOf(type: WorkflowType): Promise<FormFieldKinds | undefined> {
  const id = requestTypeIdOf(type);
  if (id === null) return undefined;
  const requestType = await findRequestType(id);
  const map = new Map<string, { kind: 'number' | 'choice' | 'yes_no'; options: string[] }>();
  for (const field of requestType?.fields ?? []) {
    if (TESTABLE_KINDS.includes(field.kind)) {
      map.set(field.key, { kind: field.kind as 'number' | 'choice' | 'yes_no', options: field.options });
    }
  }
  return map;
}

/** A request type's workflow can only be made for a type that has approval steps. */
async function checkRequestType(type: WorkflowType): Promise<void> {
  const id = requestTypeIdOf(type);
  if (id === null) return;
  const requestType = await findRequestType(id);
  if (!requestType) throw badRequest('That request type no longer exists.');
  if (!requestType.needsApproval) {
    throw badRequest(`${requestType.name} goes straight to HR. Give it approval steps first, under Request types.`);
  }
}

/** Every specific account, group and permission a definition names must exist now. */
async function checkReferences(stages: StageDef[]): Promise<void> {
  const accountIds = new Set<number>();
  const groupIds = new Set<number>();
  for (const stageDef of stages) {
    for (const spec of [...stageDef.approvers, ...stageDef.escalateTo, ...stageDef.fallback]) {
      if (spec.kind === 'specific') spec.accountIds.forEach((id) => accountIds.add(id));
      if (spec.kind === 'group') groupIds.add(spec.groupId);
    }
    if (stageDef.escalateAfterHours !== null && stageDef.escalateTo.length === 0) {
      throw badRequest(`Stage "${stageDef.name}" escalates, but not to anyone. Choose who it escalates to.`);
    }
  }
  if (accountIds.size > 0) {
    const ids = [...accountIds];
    const found = await query<RowDataPacket & { id: number }>(
      `SELECT id FROM accounts WHERE status = 'active' AND id IN (${ids.map(() => '?').join(',')})`,
      ids,
    );
    if (found.length !== ids.length) throw badRequest('One of the people chosen no longer has an active account.');
  }
  if (groupIds.size > 0) {
    const ids = [...groupIds];
    const found = await query<RowDataPacket & { id: number }>(
      `SELECT id FROM wf_approval_groups WHERE is_active = 1 AND id IN (${ids.map(() => '?').join(',')})`,
      ids,
    );
    if (found.length !== ids.length) throw badRequest('One of the groups chosen does not exist or is switched off.');
  }
}

export async function listDefinitions(type?: WorkflowType): Promise<WorkflowDefinition[]> {
  await ensureDefaultWorkflows();
  // A bounded list: a few workflows per type at most.
  // The built-in kinds in their order, then the request types' (FIELD is 0 for those).
  const rows = await query<DefinitionRow>(
    `SELECT * FROM wf_definitions ${type ? 'WHERE workflow_type = ?' : ''}
      ORDER BY FIELD(workflow_type, 'leave','wfh','field','attendance_correction','permission') = 0,
               FIELD(workflow_type, 'leave','wfh','field','attendance_correction','permission'), workflow_type,
               is_default ASC, priority DESC, id ASC
      LIMIT 500`,
    type ? [type] : [],
  );
  return assemble(rows);
}

export async function findDefinition(id: number): Promise<WorkflowDefinition | null> {
  const rows = await query<DefinitionRow>('SELECT * FROM wf_definitions WHERE id = ?', [id]);
  return (await assemble(rows))[0] ?? null;
}

export async function createDefinition(input: CreateDefinitionInput, by: string): Promise<WorkflowDefinition> {
  await ensureDefaultWorkflows();
  await checkRequestType(input.workflowType);
  const problems = conditionProblems(input.workflowType, input.conditions as ConditionDef[], await formFieldKindsOf(input.workflowType));
  if (problems.length > 0) throw badRequest(problems[0]!);
  await checkReferences(input.stages);
  const id = await withTransaction(async (connection) => {
    const [inserted] = await connection.execute<ResultSetHeader>(
      `INSERT INTO wf_definitions (workflow_type, name, description, priority, is_default, is_active, created_by_name, updated_by_name)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      [input.workflowType, input.name, input.description, input.priority, input.isActive ? 1 : 0, by, by],
    );
    await writeChildren(connection, inserted.insertId, input.conditions as ConditionDef[], input.stages as StageDef[]);
    return inserted.insertId;
  });
  return (await findDefinition(id))!;
}

/**
 * Replaces a definition and bumps its version. Requests already submitted keep the
 * version they were submitted under (their instance holds a snapshot). The default for a
 * type stays a catch-all: no conditions, always on.
 */
export async function updateDefinition(id: number, input: UpdateDefinitionInput, by: string): Promise<WorkflowDefinition> {
  const current = await findDefinition(id);
  if (!current) throw notFound('Workflow not found.');
  if (current.isDefault && input.conditions.length > 0) {
    throw badRequest('The default workflow applies to every request no other workflow takes, so it has no conditions.');
  }
  if (current.isDefault && !input.isActive) {
    throw conflict('The default workflow cannot be switched off: it is what applies when nothing else does.', 'default_workflow');
  }
  const problems = conditionProblems(current.workflowType, input.conditions as ConditionDef[], await formFieldKindsOf(current.workflowType));
  if (problems.length > 0) throw badRequest(problems[0]!);
  await checkReferences(input.stages as StageDef[]);

  await withTransaction(async (connection) => {
    await connection.execute(
      `UPDATE wf_definitions SET name = ?, description = ?, priority = ?, is_active = ?, version = version + 1, updated_by_name = ?
        WHERE id = ?`,
      [input.name, input.description, current.isDefault ? 0 : input.priority, input.isActive ? 1 : 0, by, id],
    );
    await writeChildren(connection, id, input.conditions as ConditionDef[], input.stages as StageDef[]);
  });
  return (await findDefinition(id))!;
}

export async function deleteDefinition(id: number): Promise<WorkflowDefinition> {
  const current = await findDefinition(id);
  if (!current) throw notFound('Workflow not found.');
  if (current.isDefault) throw conflict('The default workflow cannot be deleted. Edit it instead.', 'default_workflow');
  // Instances keep their snapshot; the definition id on them simply stops resolving.
  await execute('DELETE FROM wf_definitions WHERE id = ? AND is_default = 0', [id]);
  return current;
}

/* -------------------------------------------------------------------------- */
/* Choosing                                                                    */
/* -------------------------------------------------------------------------- */

/** The facts a condition tests, for one request; a request type's form answers as `form.<key>`. */
export type WorkflowFacts = {
  leave_type_id?: number;
  days?: number;
  half_day?: boolean;
  minutes?: number;
  department_id?: number | null;
  employment_status?: string | null;
  created_on_behalf?: boolean;
  [answer: `form.${string}`]: string | number | boolean | null | undefined;
};

function holds(condition: ConditionDef, facts: WorkflowFacts): boolean {
  const actual = (facts as Record<string, unknown>)[condition.field];
  const expected = condition.value;
  if (actual === undefined) return false;
  const equal = (a: unknown, b: unknown) => (a === null || b === null ? a === b : String(a) === String(b));
  switch (condition.operator) {
    case 'eq':
      return equal(actual, expected);
    case 'neq':
      return !equal(actual, expected);
    case 'in':
      return Array.isArray(expected) && expected.some((value) => equal(actual, value));
    case 'gt':
      return typeof actual === 'number' && actual > Number(expected);
    case 'gte':
      return typeof actual === 'number' && actual >= Number(expected);
    case 'lt':
      return typeof actual === 'number' && actual < Number(expected);
    case 'lte':
      return typeof actual === 'number' && actual <= Number(expected);
    default:
      return false;
  }
}

/**
 * The workflow that applies: the highest-priority active one whose conditions all hold, else
 * the default. `typeName` names a request type's code default, should its stored one be gone.
 */
export async function pickDefinition(
  type: WorkflowType,
  facts: WorkflowFacts,
  typeName?: string,
): Promise<DefinitionSnapshot & { definitionId: number | null }> {
  const definitions = (await listDefinitions(type)).filter((definition) => definition.isActive);
  const candidates = definitions
    .filter((definition) => !definition.isDefault)
    .sort((a, b) => b.priority - a.priority || a.id - b.id);
  const chosen =
    candidates.find((definition) => definition.conditions.every((condition) => holds(condition, facts))) ??
    definitions.find((definition) => definition.isDefault);
  if (!chosen) {
    // Unreachable once the defaults exist; the code's own default keeps a request moving.
    const def = defaultFor(type, typeName);
    return { definitionId: null, id: null, name: def.name, version: 0, stages: def.stages };
  }
  return { definitionId: chosen.id, id: chosen.id, name: chosen.name, version: chosen.version, stages: chosen.stages };
}

/* -------------------------------------------------------------------------- */
/* Approval groups                                                             */
/* -------------------------------------------------------------------------- */

export type ApprovalGroup = {
  id: number;
  name: string;
  description: string | null;
  isActive: boolean;
  members: Array<{ accountId: number; name: string; email: string }>;
  /** Workflows that name this group. */
  usedBy: string[];
};

async function groupMembers(ids: number[]): Promise<Map<number, ApprovalGroup['members']>> {
  const map = new Map<number, ApprovalGroup['members']>();
  if (ids.length === 0) return map;
  const rows = await query<RowDataPacket & { group_id: number; account_id: number; name: string; email: string }>(
    `SELECT m.group_id, m.account_id, a.name, a.email FROM wf_approval_group_members m JOIN accounts a ON a.id = m.account_id
      WHERE m.group_id IN (${ids.map(() => '?').join(',')}) ORDER BY a.name`,
    ids,
  );
  for (const row of rows) {
    const list = map.get(row.group_id) ?? [];
    list.push({ accountId: Number(row.account_id), name: row.name, email: row.email });
    map.set(row.group_id, list);
  }
  return map;
}

async function groupUsage(groupId: number): Promise<string[]> {
  const rows = await query<RowDataPacket & { name: string }>(
    `SELECT DISTINCT d.name FROM wf_stage_approvers a
       JOIN wf_stages s ON s.id = a.stage_id JOIN wf_definitions d ON d.id = s.definition_id
      WHERE a.kind = 'group' AND CAST(JSON_UNQUOTE(JSON_EXTRACT(a.ref, '$.groupId')) AS UNSIGNED) = ?`,
    [groupId],
  );
  return rows.map((row) => row.name);
}

export async function listGroups(paging: { page: number; pageSize: number }): Promise<Page<ApprovalGroup>> {
  const count = await queryOne<RowDataPacket & { total: number }>('SELECT COUNT(*) AS total FROM wf_approval_groups');
  const rows = await query<RowDataPacket & { id: number; name: string; description: string | null; is_active: number }>(
    `SELECT id, name, description, is_active FROM wf_approval_groups ORDER BY name ASC
      LIMIT ${Number(paging.pageSize)} OFFSET ${Number((paging.page - 1) * paging.pageSize)}`,
  );
  const members = await groupMembers(rows.map((row) => row.id));
  const items: ApprovalGroup[] = [];
  for (const row of rows) {
    items.push({
      id: row.id,
      name: row.name,
      description: row.description,
      isActive: Number(row.is_active) === 1,
      members: members.get(row.id) ?? [],
      usedBy: await groupUsage(row.id),
    });
  }
  return { items, total: Number(count?.total ?? 0), page: paging.page, pageSize: paging.pageSize };
}

export async function findGroup(id: number): Promise<ApprovalGroup | null> {
  const row = await queryOne<RowDataPacket & { id: number; name: string; description: string | null; is_active: number }>(
    'SELECT id, name, description, is_active FROM wf_approval_groups WHERE id = ?',
    [id],
  );
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    isActive: Number(row.is_active) === 1,
    members: (await groupMembers([row.id])).get(row.id) ?? [],
    usedBy: await groupUsage(row.id),
  };
}

async function writeMembers(connection: PoolConnection, groupId: number, accountIds: number[]): Promise<void> {
  await connection.execute('DELETE FROM wf_approval_group_members WHERE group_id = ?', [groupId]);
  for (const accountId of [...new Set(accountIds)]) {
    await connection.execute('INSERT INTO wf_approval_group_members (group_id, account_id) VALUES (?, ?)', [groupId, accountId]);
  }
}

async function checkMembers(accountIds: number[]): Promise<void> {
  const ids = [...new Set(accountIds)];
  if (ids.length === 0) return;
  const found = await query<RowDataPacket & { id: number }>(
    `SELECT id FROM accounts WHERE status = 'active' AND id IN (${ids.map(() => '?').join(',')})`,
    ids,
  );
  if (found.length !== ids.length) throw badRequest('One of the members no longer has an active account.');
}

function duplicateName(error: unknown): boolean {
  return (error as { code?: string }).code === 'ER_DUP_ENTRY';
}

export async function createGroup(input: GroupInput): Promise<ApprovalGroup> {
  await checkMembers(input.memberAccountIds);
  try {
    const id = await withTransaction(async (connection) => {
      const [inserted] = await connection.execute<ResultSetHeader>(
        'INSERT INTO wf_approval_groups (name, description, is_active) VALUES (?, ?, ?)',
        [input.name, input.description, input.isActive ? 1 : 0],
      );
      await writeMembers(connection, inserted.insertId, input.memberAccountIds);
      return inserted.insertId;
    });
    return (await findGroup(id))!;
  } catch (error) {
    if (duplicateName(error)) throw badRequest('A group with that name already exists.', { name: 'Choose another name.' });
    throw error;
  }
}

export async function updateGroup(id: number, input: GroupInput): Promise<ApprovalGroup> {
  const current = await findGroup(id);
  if (!current) throw notFound('Group not found.');
  if (!input.isActive && current.usedBy.length > 0) {
    throw conflict(`This group is used by ${current.usedBy.join(', ')}. Change those workflows first.`, 'group_in_use');
  }
  await checkMembers(input.memberAccountIds);
  try {
    await withTransaction(async (connection) => {
      await connection.execute('UPDATE wf_approval_groups SET name = ?, description = ?, is_active = ? WHERE id = ?', [
        input.name,
        input.description,
        input.isActive ? 1 : 0,
        id,
      ]);
      await writeMembers(connection, id, input.memberAccountIds);
    });
  } catch (error) {
    if (duplicateName(error)) throw badRequest('A group with that name already exists.', { name: 'Choose another name.' });
    throw error;
  }
  return (await findGroup(id))!;
}

export async function deleteGroup(id: number): Promise<ApprovalGroup> {
  const current = await findGroup(id);
  if (!current) throw notFound('Group not found.');
  if (current.usedBy.length > 0) {
    throw conflict(`This group is used by ${current.usedBy.join(', ')}. Change those workflows first.`, 'group_in_use');
  }
  await execute('DELETE FROM wf_approval_groups WHERE id = ?', [id]);
  return current;
}

/** The active members of a group, as account ids. */
export async function groupAccountIds(groupId: number): Promise<number[]> {
  const rows = await query<RowDataPacket & { account_id: number }>(
    `SELECT m.account_id FROM wf_approval_group_members m
       JOIN wf_approval_groups g ON g.id = m.group_id AND g.is_active = 1
       JOIN accounts a ON a.id = m.account_id AND a.status = 'active'
      WHERE m.group_id = ?`,
    [groupId],
  );
  return rows.map((row) => Number(row.account_id));
}
