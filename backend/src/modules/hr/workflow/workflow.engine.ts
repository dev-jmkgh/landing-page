import type { PoolConnection } from 'mysql2/promise';
import {
  execute,
  query,
  queryOne,
  withTransaction,
  type ResultSetHeader,
  type RowDataPacket,
  type SqlParam,
} from '../../../db/pool';
import { badRequest, HttpError, notFound } from '../../../utils/httpError';
import { describeError, logger } from '../../../utils/logger';
import { PERMISSIONS } from '../../accounts/rbac.catalogue';
import { holds, type PermissionSet } from '../../accounts/rbac.service';
import type { Reviewer } from '../attendance/regularisation.service';
import {
  accountOfHrUser,
  delegatorsFor,
  departmentHeadOf,
  managerChain,
} from '../hierarchy/hierarchy.service';
import type { Page } from '../hr.schema';
import type { ApprovalChanges } from '../leave/leave.service';
import { notifyHr } from '../notifications/hrNotifications.repository';
import { OVERRIDE_PERMISSION, ensureDefaultWorkflows, groupAccountIds, pickDefinition } from './workflow.definitions';
import { REQUEST_APPROVE_PERMISSION } from '../requests/requestTypes';
import { ADAPTERS, RECORD_TABLES, type RecordInfo } from './workflow.records';
import {
  RECORD_TYPES,
  builtInLabel,
  isBuiltInWorkflowType,
  type ApproverSpec,
  type BuiltInWorkflowType,
  type DefinitionSnapshot,
  type InboxTask,
  type RecordType,
  type WorkflowHistoryEntry,
  type WorkflowTaskView,
  type WorkflowType,
  type WorkflowView,
} from './workflow.schema';

/**
 * The workflow engine (phase 6 of docs/unified-platform.md).
 *
 * WHO approves is the workflow's; WHAT approving does stays with each request type
 * (`workflow.records.ts`). For one request:
 *
 *   submitted   `startWorkflow` picks the workflow (conditions, priority), freezes it on an
 *               instance, and opens stage 1: one task per approver it names, or one shared
 *               task for a pool ("anyone holding hrm.leave.approve"). Nobody → the stage's
 *               fallback → the type's HR pool, so a request is never left with no one.
 *   decided     `decide`: the actor's own task (or a task of someone they stand in for, or a
 *               pool they belong to). 'any' — one approval completes the stage; 'all' —
 *               every task must. A rejection ends it. The last stage's approval calls the
 *               request type's approval.
 *   override    someone holding `hrm.workflows.override` decides at any stage, recorded as
 *               such — HR's power to decide anything, which the default workflows keep.
 *   escalated   a task waiting past its stage's hours gets the stage's escalation approvers
 *               added (`escalateDueTasks`, from the HR scheduler).
 *   cancelled   the employee withdrew the request.
 *
 * Decisions on one request are serialised by a lock on its instance row; the request
 * type's own decision code runs inside that, so a refusal there (an entitlement exceeded)
 * leaves the workflow exactly where it was.
 *
 * Nobody decides their own request, through any path.
 */

/** Whoever is acting: the HR app, HR self-service on the website, or the HR office. */
export type EngineActor = {
  accountId: number | null;
  name: string;
  email: string | null;
  /** Their HR profile, if any — their own requests are never theirs to decide. */
  hrUserId: number | null;
  /** How the decision is written on the request (reviewer type and id space). */
  reviewer: Reviewer;
  /** Their HR permissions. */
  permissions: PermissionSet;
  via: 'cookie' | 'bearer';
  /** The profile id they acted as, for the audit log. */
  profileId: number | null;
};

/** Who takes a stage when its approvers and fallback find nobody: HR, for that type. */
export const DEFAULT_POOL: Record<BuiltInWorkflowType, string> = {
  leave: 'hrm.leave.approve',
  wfh: 'hrm.leave.approve',
  field: 'hrm.leave.approve',
  attendance_correction: 'hrm.corrections.approve',
  permission: 'hrm.permission.approve',
};

/** The HR pool of any workflow type: a request type's is whoever may approve requests. */
export function defaultPool(type: WorkflowType): string {
  return isBuiltInWorkflowType(type) ? DEFAULT_POOL[type] : REQUEST_APPROVE_PERMISSION;
}

/* -------------------------------------------------------------------------- */
/* Rows                                                                        */
/* -------------------------------------------------------------------------- */

interface InstanceRow extends RowDataPacket {
  id: number;
  record_type: RecordType;
  record_id: number;
  workflow_type: WorkflowType;
  definition_id: number | null;
  definition_version: number | null;
  definition_snapshot: unknown;
  subject_user_id: number;
  subject_account_id: number | null;
  status: 'in_progress' | 'approved' | 'rejected' | 'cancelled';
  current_stage_no: number;
}

interface TaskRow extends RowDataPacket {
  id: number;
  instance_id: number;
  stage_no: number;
  approver_account_id: number | null;
  approver_permission: string | null;
  approver_label: string;
  via: 'direct' | 'fallback' | 'escalation';
  status: 'pending' | 'approved' | 'rejected' | 'skipped';
  due_at: Date | string | null;
  escalated_at: Date | string | null;
  acted_at: Date | string | null;
  acted_by_name: string | null;
  comment: string | null;
  created_at: Date | string;
}

const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);

function snapshotOf(row: InstanceRow): DefinitionSnapshot {
  const raw = typeof row.definition_snapshot === 'string' ? JSON.parse(row.definition_snapshot) : row.definition_snapshot;
  return raw as DefinitionSnapshot;
}

async function select<T extends RowDataPacket>(db: PoolConnection | null, sql: string, params: SqlParam[]): Promise<T[]> {
  if (db) {
    const [rows] = await db.execute<T[]>(sql, params);
    return rows;
  }
  return query<T>(sql, params);
}

async function run(db: PoolConnection | null, sql: string, params: SqlParam[]): Promise<ResultSetHeader> {
  if (db) {
    const [result] = await db.execute<ResultSetHeader>(sql, params);
    return result;
  }
  return execute(sql, params);
}

async function instanceFor(recordType: RecordType, recordId: number, db: PoolConnection | null = null, lock = false) {
  const rows = await select<InstanceRow>(
    db,
    `SELECT * FROM wf_instances WHERE record_type = ? AND record_id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [recordType, recordId],
  );
  return rows[0] ?? null;
}

async function addHistory(
  db: PoolConnection | null,
  entry: {
    instanceId: number;
    stageNo: number | null;
    action: string;
    actorAccountId?: number | null;
    actorName?: string | null;
    comment?: string | null;
    meta?: Record<string, unknown> | null;
  },
): Promise<void> {
  await run(
    db,
    `INSERT INTO wf_history (instance_id, stage_no, actor_account_id, actor_name, action, comment, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.instanceId,
      entry.stageNo,
      entry.actorAccountId ?? null,
      entry.actorName ? entry.actorName.slice(0, 120) : null,
      entry.action,
      entry.comment ?? null,
      entry.meta ? JSON.stringify(entry.meta) : null,
    ],
  );
}

/* -------------------------------------------------------------------------- */
/* Who approves                                                                */
/* -------------------------------------------------------------------------- */

type Resolved = { accountId: number | null; permission: string | null; label: string };

function poolLabel(code: string): string {
  const label = PERMISSIONS.find((permission) => permission.code === code)?.label ?? code;
  return `Anyone who can ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

async function accountNames(ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const rows = await query<RowDataPacket & { id: number; name: string }>(
    `SELECT id, name FROM accounts WHERE status = 'active' AND id IN (${ids.map(() => '?').join(',')})`,
    ids,
  );
  return new Map(rows.map((row) => [Number(row.id), row.name]));
}

/**
 * The approvers a list of specs names for one subject: people (by account) and pools (by
 * permission). The subject is never one of them; nobody appears twice; a manager or head
 * who cannot act (switched off, deleted) is skipped rather than given a task nobody will do.
 */
async function resolveApprovers(specs: ApproverSpec[], subjectUserId: number, subjectAccountId: number | null): Promise<Resolved[]> {
  const resolved: Resolved[] = [];
  const people: number[] = [];
  const pools = new Set<string>();

  for (const spec of specs) {
    switch (spec.kind) {
      case 'reporting_manager': {
        const link = (await managerChain(subjectUserId, 1))[0];
        if (link?.usable && link.accountId) people.push(link.accountId);
        break;
      }
      case 'manager_level': {
        const link = (await managerChain(subjectUserId, spec.level))[spec.level - 1];
        if (link?.usable && link.accountId) people.push(link.accountId);
        break;
      }
      case 'department_head': {
        const head = await departmentHeadOf(subjectUserId);
        if (head?.usable && head.accountId) people.push(head.accountId);
        break;
      }
      case 'specific':
        people.push(...spec.accountIds);
        break;
      case 'group':
        people.push(...(await groupAccountIds(spec.groupId)));
        break;
      case 'permission':
        pools.add(spec.code);
        break;
    }
  }

  const unique = [...new Set(people)].filter((id) => id !== subjectAccountId);
  const names = await accountNames(unique);
  for (const id of unique) {
    const name = names.get(id);
    if (name) resolved.push({ accountId: id, permission: null, label: name });
  }
  for (const code of pools) resolved.push({ accountId: null, permission: code, label: poolLabel(code) });
  return resolved;
}

/** Tells approvers with an HR profile there is something for them (the app's inbox). */
async function notifyApprovers(
  accountIds: number[],
  info: RecordInfo,
  stage: { no: number; count: number; name: string },
  taskByAccount: Map<number, number>,
  reason: 'new' | 'escalated',
): Promise<void> {
  if (accountIds.length === 0) return;
  const rows = await query<RowDataPacket & { id: number; account_id: number }>(
    `SELECT id, account_id FROM hr_users
      WHERE account_id IN (${accountIds.map(() => '?').join(',')}) AND deleted_at IS NULL AND approval_status = 'approved'`,
    accountIds,
  );
  for (const row of rows) {
    await notifyHr({
      userIds: [row.id],
      kind: 'approval_needed',
      title: `${info.typeLabel} from ${info.subjectName} ${
        reason === 'escalated' ? 'is waiting — escalated to you' : 'needs your approval'
      }`,
      body: `${info.summary}.${stage.count > 1 ? ` Stage ${stage.no} of ${stage.count}: ${stage.name}.` : ''}`,
      entityType: 'approval_task',
      entityId: taskByAccount.get(Number(row.account_id)) ?? null,
    });
  }
}

/**
 * Opens a stage: its tasks, or its fallback's, or HR's. Runs on the pool, after the
 * transaction that decided the previous stage committed.
 */
async function openStage(instance: InstanceRow, stageNo: number, snapshot: DefinitionSnapshot, info: RecordInfo): Promise<void> {
  const stage = snapshot.stages[stageNo - 1];
  if (!stage) return;

  let via: 'direct' | 'fallback' = 'direct';
  let approvers = await resolveApprovers(stage.approvers, instance.subject_user_id, instance.subject_account_id);
  if (approvers.length === 0) {
    via = 'fallback';
    approvers = await resolveApprovers(stage.fallback, instance.subject_user_id, instance.subject_account_id);
    if (approvers.length === 0) {
      const code = defaultPool(instance.workflow_type);
      approvers = [{ accountId: null, permission: code, label: poolLabel(code) }];
    }
    await addHistory(null, {
      instanceId: instance.id,
      stageNo,
      action: 'reassigned',
      actorName: 'System',
      comment: 'Nobody named for this step was available, so it went to the backup approvers.',
      meta: { to: approvers.map((approver) => approver.label) },
    });
  }

  const taskByAccount = new Map<number, number>();
  for (const approver of approvers) {
    const inserted = await execute(
      `INSERT INTO wf_tasks (instance_id, stage_no, approver_account_id, approver_permission, approver_label, via, due_at)
       VALUES (?, ?, ?, ?, ?, ?, ${stage.escalateAfterHours ? 'DATE_ADD(NOW(), INTERVAL ? HOUR)' : 'NULL'})`,
      [
        instance.id,
        stageNo,
        approver.accountId,
        approver.permission,
        approver.label.slice(0, 160),
        via,
        ...(stage.escalateAfterHours ? [stage.escalateAfterHours] : []),
      ],
    );
    if (approver.accountId) taskByAccount.set(approver.accountId, inserted.insertId);
  }

  /*
   * People are told; pools see the inbox and the website's badges. At stage 1 the direct
   * manager already had the request's own notice ("… request from Ravi"), so not twice.
   */
  const directManager = stageNo === 1 ? (await managerChain(instance.subject_user_id, 1))[0]?.accountId ?? null : null;
  const toTell = [...taskByAccount.keys()].filter((id) => id !== directManager);
  await notifyApprovers(toTell, info, { no: stageNo, count: snapshot.stages.length, name: stage.name }, taskByAccount, 'new');
}

/* -------------------------------------------------------------------------- */
/* Starting                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Starts the workflow for a request just raised. Idempotent: a second call finds the
 * instance. Called by the request types after they insert; a request that somehow has
 * none is given one by the sweep (`sweepWorkflows`) or when first decided.
 */
export async function startWorkflow(recordType: RecordType, recordId: number): Promise<void> {
  await ensureDefaultWorkflows();
  const info = await ADAPTERS[recordType].load(recordId);
  if (!info || info.status !== 'pending') return;
  if (await instanceFor(recordType, recordId)) return;

  const snapshot = await pickDefinition(info.workflowType, info.facts, info.typeLabel);
  const subjectAccountId = await accountOfHrUser(info.userId);
  let instanceId: number;
  try {
    const inserted = await execute(
      `INSERT INTO wf_instances
         (record_type, record_id, workflow_type, definition_id, definition_version, definition_snapshot,
          subject_user_id, subject_account_id, status, current_stage_no)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', 1)`,
      [
        recordType,
        recordId,
        info.workflowType,
        snapshot.definitionId,
        snapshot.version,
        JSON.stringify({ id: snapshot.id, name: snapshot.name, version: snapshot.version, stages: snapshot.stages }),
        info.userId,
        subjectAccountId,
      ],
    );
    instanceId = inserted.insertId;
  } catch (error) {
    // Started by a concurrent call: its instance stands.
    if ((error as { code?: string }).code === 'ER_DUP_ENTRY') return;
    throw error;
  }

  await addHistory(null, {
    instanceId,
    stageNo: null,
    action: 'submitted',
    actorName: info.createdByName ?? info.subjectName,
    meta: {
      workflow: snapshot.name,
      version: snapshot.version,
      ...(info.createdByName ? { onBehalfOf: info.subjectName } : {}),
    },
  });
  const instance = (await instanceFor(recordType, recordId))!;
  await openStage(instance, 1, snapshotOf(instance), info);
}

/** For the request types: start it, but never fail the request over it. */
export async function startWorkflowQuietly(recordType: RecordType, recordId: number): Promise<void> {
  try {
    await startWorkflow(recordType, recordId);
  } catch (error) {
    logger.warn('Could not start the approval workflow; the sweep will', { recordType, recordId, ...describeError(error) });
  }
}

/* -------------------------------------------------------------------------- */
/* Deciding                                                                    */
/* -------------------------------------------------------------------------- */

type Actionable = { task: TaskRow; reason: 'assigned' | 'stand_in' | 'pool' };

/** The task this actor may act on now, at the instance's current stage. */
async function actionableTask(db: PoolConnection | null, instance: InstanceRow, actor: EngineActor, lock = false): Promise<Actionable | null> {
  const tasks = await select<TaskRow>(
    db,
    `SELECT * FROM wf_tasks WHERE instance_id = ? AND stage_no = ? AND status = 'pending' ORDER BY id${lock ? ' FOR UPDATE' : ''}`,
    [instance.id, instance.current_stage_no],
  );
  if (actor.accountId !== null) {
    const own = tasks.find((task) => task.approver_account_id !== null && Number(task.approver_account_id) === actor.accountId);
    if (own) return { task: own, reason: 'assigned' };
    const delegators = await delegatorsFor(actor.accountId);
    const standIn = tasks.find(
      (task) => task.approver_account_id !== null && delegators.includes(Number(task.approver_account_id)),
    );
    if (standIn) return { task: standIn, reason: 'stand_in' };
  }
  const pool = tasks.find((task) => task.approver_permission !== null && holds(actor.permissions, task.approver_permission));
  return pool ? { task: pool, reason: 'pool' } : null;
}

export type DecideOutcome = {
  /** final: the request is decided; stage: this stage moved on; waiting: others in an 'all' stage still must. */
  outcome: 'final' | 'stage' | 'waiting';
  via: 'task' | 'override';
  info: RecordInfo;
};

function hasChanges(changes: ApprovalChanges | undefined): boolean {
  return Boolean(changes && (changes.startDate || changes.endDate || (changes.paidDays !== undefined && changes.paidDays !== null)));
}

/** Instance for a pending request, started now if it never was. */
async function ensureInstance(recordType: RecordType, recordId: number): Promise<InstanceRow | null> {
  const existing = await instanceFor(recordType, recordId);
  if (existing) return existing;
  await startWorkflow(recordType, recordId);
  return instanceFor(recordType, recordId);
}

/**
 * Approves or rejects a request as `actor`: on their task, or — holding
 * `hrm.workflows.override` — outside the workflow. Throws the refusal the screen should
 * show: already decided, their own request, or "waiting for …".
 */
export async function decide(
  recordType: RecordType,
  recordId: number,
  actor: EngineActor,
  decision: 'approve' | 'reject',
  note: string | null,
  changes?: ApprovalChanges,
): Promise<DecideOutcome> {
  const adapter = ADAPTERS[recordType];
  const info = await adapter.load(recordId);
  if (!info) throw notFound('Request not found.');
  if (info.status !== 'pending') throw badRequest('That request has already been decided.');
  if (actor.hrUserId !== null && actor.hrUserId === info.userId) {
    throw new HttpError(403, 'You cannot decide your own request.', { code: 'own_request' });
  }

  const started = await ensureInstance(recordType, recordId);
  if (!started) throw badRequest('That request has already been decided.');

  const result = await withTransaction(async (connection) => {
    const instance = (await instanceFor(recordType, recordId, connection, true))!;
    if (instance.status !== 'in_progress') throw badRequest('That request has already been decided.');
    const snapshot = snapshotOf(instance);
    const stageNo = instance.current_stage_no;
    const stage = snapshot.stages[stageNo - 1];
    const isLast = stageNo >= snapshot.stages.length;

    const found = await actionableTask(connection, instance, actor, true);
    const skipPending = (except: number | null) =>
      connection.execute(
        `UPDATE wf_tasks SET status = 'skipped' WHERE instance_id = ? AND status = 'pending'${except ? ' AND id <> ?' : ''}`,
        except ? [instance.id, except] : [instance.id],
      );
    const close = (status: 'approved' | 'rejected') =>
      connection.execute("UPDATE wf_instances SET status = ?, completed_at = NOW() WHERE id = ?", [status, instance.id]);
    const markTask = (task: TaskRow, status: 'approved' | 'rejected') =>
      connection.execute(
        `UPDATE wf_tasks SET status = ?, acted_at = NOW(), acted_by_account_id = ?, acted_by_name = ?, comment = ? WHERE id = ?`,
        [status, actor.accountId, actor.name.slice(0, 120), note, task.id],
      );
    const historyMeta = (extra: Record<string, unknown> = {}) => ({
      ...(found?.reason === 'stand_in' ? { standInFor: found.task.approver_label } : {}),
      ...extra,
    });

    if (found) {
      if (hasChanges(changes) && !isLast) {
        throw badRequest('Dates and paid days can only be changed at the final approval.');
      }
      if (decision === 'reject') {
        await adapter.reject(recordId, actor.reviewer, note);
        await markTask(found.task, 'rejected');
        await skipPending(found.task.id);
        await close('rejected');
        await addHistory(connection, {
          instanceId: instance.id,
          stageNo,
          action: 'rejected',
          actorAccountId: actor.accountId,
          actorName: actor.name,
          comment: note,
          meta: historyMeta(),
        });
        return { outcome: 'final' as const, nextStage: null };
      }

      const others = await select<TaskRow>(
        connection,
        "SELECT id FROM wf_tasks WHERE instance_id = ? AND stage_no = ? AND status = 'pending' AND id <> ?",
        [instance.id, stageNo, found.task.id],
      );
      const stageDone = stage?.decision !== 'all' || others.length === 0;

      if (!stageDone) {
        await markTask(found.task, 'approved');
        await addHistory(connection, {
          instanceId: instance.id,
          stageNo,
          action: 'approved',
          actorAccountId: actor.accountId,
          actorName: actor.name,
          comment: note,
          meta: historyMeta({ waitingFor: others.length }),
        });
        return { outcome: 'waiting' as const, nextStage: null };
      }

      if (isLast) {
        await adapter.approve(recordId, actor.reviewer, note, changes);
        await markTask(found.task, 'approved');
        await skipPending(found.task.id);
        await close('approved');
        await addHistory(connection, {
          instanceId: instance.id,
          stageNo,
          action: 'approved',
          actorAccountId: actor.accountId,
          actorName: actor.name,
          comment: note,
          meta: historyMeta({ final: true }),
        });
        return { outcome: 'final' as const, nextStage: null };
      }

      await markTask(found.task, 'approved');
      await skipPending(found.task.id);
      await connection.execute('UPDATE wf_instances SET current_stage_no = ? WHERE id = ?', [stageNo + 1, instance.id]);
      await addHistory(connection, {
        instanceId: instance.id,
        stageNo,
        action: 'stage_completed',
        actorAccountId: actor.accountId,
        actorName: actor.name,
        comment: note,
        meta: historyMeta({ next: snapshot.stages[stageNo]?.name ?? null }),
      });
      return { outcome: 'stage' as const, nextStage: stageNo + 1 };
    }

    if (holds(actor.permissions, OVERRIDE_PERMISSION)) {
      const waiting = await select<TaskRow>(
        connection,
        "SELECT approver_label FROM wf_tasks WHERE instance_id = ? AND stage_no = ? AND status = 'pending'",
        [instance.id, stageNo],
      );
      if (decision === 'approve') await adapter.approve(recordId, actor.reviewer, note, changes);
      else await adapter.reject(recordId, actor.reviewer, note);
      await skipPending(null);
      await close(decision === 'approve' ? 'approved' : 'rejected');
      await addHistory(connection, {
        instanceId: instance.id,
        stageNo,
        action: 'overridden',
        actorAccountId: actor.accountId,
        actorName: actor.name,
        comment: note,
        meta: { decision, stage: stage?.name ?? null, waitingFor: waiting.map((task) => task.approver_label) },
      });
      return { outcome: 'final' as const, nextStage: null, override: true };
    }

    const waiting = await select<TaskRow>(
      connection,
      "SELECT approver_label FROM wf_tasks WHERE instance_id = ? AND stage_no = ? AND status = 'pending'",
      [instance.id, stageNo],
    );
    const labels = [...new Set(waiting.map((task) => task.approver_label))];
    // "waiting for anyone who can approve leave", mid-sentence.
    const inSentence = labels.map((label) => (label.startsWith('Anyone who can') ? `a${label.slice(1)}` : label));
    throw new HttpError(
      403,
      labels.length > 0 ? `This request is waiting for ${inSentence.join(' or ')}.` : 'This request is not waiting for you.',
      { code: 'not_your_turn', details: { waitingFor: labels, stage: stage?.name ?? null } },
    );
  });

  if (result.nextStage) {
    const instance = (await instanceFor(recordType, recordId))!;
    await openStage(instance, result.nextStage, snapshotOf(instance), info);
  }

  logger.info('Workflow decision', {
    recordType,
    recordId,
    decision,
    outcome: result.outcome,
    via: 'override' in result ? 'override' : 'task',
    accountId: actor.accountId,
  });
  return { outcome: result.outcome, via: 'override' in result ? 'override' : 'task', info };
}

/** The employee withdrew the request: the workflow ends with it. */
export async function cancelWorkflow(recordType: RecordType, recordId: number, byName: string | null): Promise<void> {
  const instance = await instanceFor(recordType, recordId);
  if (!instance || instance.status !== 'in_progress') return;
  await withTransaction(async (connection) => {
    const moved = await connection.execute<ResultSetHeader>(
      "UPDATE wf_instances SET status = 'cancelled', completed_at = NOW() WHERE id = ? AND status = 'in_progress'",
      [instance.id],
    );
    if (moved[0].affectedRows === 0) return;
    await connection.execute("UPDATE wf_tasks SET status = 'skipped' WHERE instance_id = ? AND status = 'pending'", [instance.id]);
    await addHistory(connection, {
      instanceId: instance.id,
      stageNo: instance.current_stage_no,
      action: 'cancelled',
      actorName: byName,
    });
  });
}

/** For the request types' withdraw paths: never fail the withdrawal over it. */
export async function cancelWorkflowQuietly(recordType: RecordType, recordId: number, byName: string | null): Promise<void> {
  try {
    await cancelWorkflow(recordType, recordId, byName);
  } catch (error) {
    logger.warn('Could not close the approval workflow; the sweep will', { recordType, recordId, ...describeError(error) });
  }
}

/* -------------------------------------------------------------------------- */
/* Escalation and the sweep                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Tasks waiting past their stage's hours: the stage's escalation approvers are added (the
 * original approver can still act), once per task. From the HR scheduler's tick.
 */
export async function escalateDueTasks(limit = 100): Promise<number> {
  const due = await query<TaskRow & { record_type: RecordType; record_id: number }>(
    `SELECT t.*, i.record_type, i.record_id FROM wf_tasks t JOIN wf_instances i ON i.id = t.instance_id
      WHERE t.status = 'pending' AND t.escalated_at IS NULL AND t.due_at IS NOT NULL AND t.due_at <= NOW()
        AND i.status = 'in_progress' AND t.stage_no = i.current_stage_no
      ORDER BY t.due_at ASC LIMIT ${Number(limit)}`,
    [],
  );
  let escalated = 0;
  for (const task of due) {
    const instance = await instanceFor(task.record_type, Number(task.record_id));
    if (!instance) continue;
    const snapshot = snapshotOf(instance);
    const stage = snapshot.stages[task.stage_no - 1];
    const info = await ADAPTERS[instance.record_type].load(instance.record_id);
    if (!stage || !info) continue;

    const claimed = await execute('UPDATE wf_tasks SET escalated_at = NOW() WHERE id = ? AND escalated_at IS NULL', [task.id]);
    if (claimed.affectedRows === 0) continue;

    let targets = await resolveApprovers(stage.escalateTo, instance.subject_user_id, instance.subject_account_id);
    if (targets.length === 0) {
      const code = defaultPool(instance.workflow_type);
      targets = [{ accountId: null, permission: code, label: poolLabel(code) }];
    }
    const existing = await query<TaskRow>(
      "SELECT approver_account_id, approver_permission FROM wf_tasks WHERE instance_id = ? AND stage_no = ? AND status = 'pending'",
      [instance.id, task.stage_no],
    );
    const taskByAccount = new Map<number, number>();
    const added: string[] = [];
    for (const target of targets) {
      const already = existing.some(
        (row) =>
          (target.accountId !== null && Number(row.approver_account_id) === target.accountId) ||
          (target.permission !== null && row.approver_permission === target.permission),
      );
      if (already) continue;
      const inserted = await execute(
        `INSERT INTO wf_tasks (instance_id, stage_no, approver_account_id, approver_permission, approver_label, via)
         VALUES (?, ?, ?, ?, ?, 'escalation')`,
        [instance.id, task.stage_no, target.accountId, target.permission, target.label.slice(0, 160)],
      );
      if (target.accountId) taskByAccount.set(target.accountId, inserted.insertId);
      added.push(target.label);
    }
    await addHistory(null, {
      instanceId: instance.id,
      stageNo: task.stage_no,
      action: 'escalated',
      actorName: 'System',
      comment: `Waited ${stage.escalateAfterHours} hours for ${task.approver_label}.`,
      meta: { from: task.approver_label, to: added },
    });
    await notifyApprovers(
      [...taskByAccount.keys()],
      info,
      { no: task.stage_no, count: snapshot.stages.length, name: stage.name },
      taskByAccount,
      'escalated',
    );
    escalated += 1;
  }
  return escalated;
}

/**
 * Keeps workflows in step with their requests: pending requests with no workflow get one
 * (raised before the engine, or the start failed), and workflows whose request was decided
 * or withdrawn some other way are closed. Bounded per pass.
 */
export async function sweepWorkflows(batch = 100): Promise<{ started: number; closed: number }> {
  await ensureDefaultWorkflows();
  let started = 0;
  let closed = 0;
  for (const recordType of RECORD_TYPES) {
    const table = RECORD_TABLES[recordType];
    const missing = await query<RowDataPacket & { id: number }>(
      `SELECT r.id FROM ${table} r
         LEFT JOIN wf_instances i ON i.record_type = ? AND i.record_id = r.id
        WHERE r.status = 'pending' AND i.id IS NULL
        ORDER BY r.id ASC LIMIT ${Number(batch)}`,
      [recordType],
    );
    for (const row of missing) {
      await startWorkflowQuietly(recordType, Number(row.id));
      started += 1;
    }
    const stale = await query<RowDataPacket & { id: number; record_status: string; current_stage_no: number }>(
      `SELECT i.id, r.status AS record_status, i.current_stage_no FROM wf_instances i
         JOIN ${table} r ON r.id = i.record_id
        WHERE i.record_type = ? AND i.status = 'in_progress' AND r.status <> 'pending'
        LIMIT ${Number(batch)}`,
      [recordType],
    );
    for (const row of stale) {
      // An HR request approved and handed on is `open` (or further) by now: approved.
      const status = ['approved', 'rejected', 'cancelled'].includes(row.record_status)
        ? row.record_status
        : recordType === 'hr_request' && ['open', 'in_progress', 'resolved'].includes(row.record_status)
          ? 'approved'
          : 'cancelled';
      await withTransaction(async (connection) => {
        const [moved] = await connection.execute<ResultSetHeader>(
          "UPDATE wf_instances SET status = ?, completed_at = NOW() WHERE id = ? AND status = 'in_progress'",
          [status, row.id],
        );
        if (moved.affectedRows === 0) return;
        await connection.execute("UPDATE wf_tasks SET status = 'skipped' WHERE instance_id = ? AND status = 'pending'", [row.id]);
        await addHistory(connection, {
          instanceId: row.id,
          stageNo: row.current_stage_no,
          action: 'closed',
          actorName: 'System',
          comment: `The request was ${row.record_status} directly.`,
        });
      });
      closed += 1;
    }
  }
  return { started, closed };
}

const SWEEP_THROTTLE_MS = 60_000;
let lastSweepAt = 0;
let sweeping: Promise<void> | null = null;

/** At most one sweep a minute per process, and never a failed read because of it. */
export function ensureWorkflowsCurrent(): Promise<void> {
  if (sweeping) return sweeping;
  if (Date.now() - lastSweepAt < SWEEP_THROTTLE_MS) return Promise.resolve();
  lastSweepAt = Date.now();
  sweeping = sweepWorkflows()
    .then((result) => {
      if (result.started + result.closed > 0) logger.info('Approval workflows brought in step', result);
    })
    .catch((error) => {
      logger.warn('Could not sweep approval workflows; the next read will try again', describeError(error));
      lastSweepAt = 0;
    })
    .finally(() => {
      sweeping = null;
    });
  return sweeping;
}

/* -------------------------------------------------------------------------- */
/* The inbox                                                                   */
/* -------------------------------------------------------------------------- */

/** The SQL that picks the tasks an actor may act on, with its parameters. */
async function inboxCondition(actor: EngineActor): Promise<{ sql: string; params: SqlParam[]; delegators: number[] } | null> {
  const parts: string[] = [];
  const params: SqlParam[] = [];
  let delegators: number[] = [];
  if (actor.accountId !== null) {
    delegators = await delegatorsFor(actor.accountId);
    const ids = [actor.accountId, ...delegators];
    parts.push(`t.approver_account_id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  if (actor.permissions === 'all') {
    parts.push('t.approver_permission IS NOT NULL');
  } else {
    const codes = [...actor.permissions].filter((code) => code.startsWith('hrm.'));
    if (codes.length > 0) {
      parts.push(`t.approver_permission IN (${codes.map(() => '?').join(',')})`);
      params.push(...codes);
    }
  }
  if (parts.length === 0) return null;
  return { sql: `(${parts.join(' OR ')})`, params, delegators };
}

const INBOX_FROM = `
  FROM wf_tasks t JOIN wf_instances i ON i.id = t.instance_id
 WHERE t.status = 'pending' AND i.status = 'in_progress' AND t.stage_no = i.current_stage_no
   AND i.subject_user_id <> ?`;

export async function inboxCount(actor: EngineActor): Promise<number> {
  await ensureWorkflowsCurrent();
  const condition = await inboxCondition(actor);
  if (!condition) return 0;
  const row = await queryOne<RowDataPacket & { total: number }>(
    `SELECT COUNT(DISTINCT i.id) AS total ${INBOX_FROM} AND ${condition.sql}`,
    [actor.hrUserId ?? 0, ...condition.params],
  );
  return Number(row?.total ?? 0);
}

/** What waits for this actor, oldest first, one request per row, a page at a time. */
export async function inbox(
  actor: EngineActor,
  options: { page: number; pageSize: number; workflowType?: WorkflowType | 'request' },
): Promise<Page<InboxTask>> {
  await ensureWorkflowsCurrent();
  const condition = await inboxCondition(actor);
  if (!condition) return { items: [], total: 0, page: options.page, pageSize: options.pageSize };
  // `request`: every request type's ("Other requests" on the screens).
  const typeSql = !options.workflowType
    ? ''
    : options.workflowType === 'request'
      ? " AND i.workflow_type LIKE 'request:%'"
      : ' AND i.workflow_type = ?';
  const params = [
    actor.hrUserId ?? 0,
    ...condition.params,
    ...(options.workflowType && options.workflowType !== 'request' ? [options.workflowType] : []),
  ];

  const count = await queryOne<RowDataPacket & { total: number }>(
    `SELECT COUNT(DISTINCT i.id) AS total ${INBOX_FROM} AND ${condition.sql}${typeSql}`,
    params,
  );
  const rows = await query<RowDataPacket & { instance_id: number; task_id: number }>(
    `SELECT i.id AS instance_id, MIN(t.id) AS task_id, MIN(t.created_at) AS since
       ${INBOX_FROM} AND ${condition.sql}${typeSql}
      GROUP BY i.id ORDER BY since ASC, i.id ASC
      LIMIT ${Number(options.pageSize)} OFFSET ${Number((options.page - 1) * options.pageSize)}`,
    params,
  );

  const items: InboxTask[] = [];
  for (const row of rows) {
    const instance = (await select<InstanceRow>(null, 'SELECT * FROM wf_instances WHERE id = ?', [row.instance_id]))[0];
    const task = (await select<TaskRow>(null, 'SELECT * FROM wf_tasks WHERE id = ?', [row.task_id]))[0];
    if (!instance || !task) continue;
    const info = await ADAPTERS[instance.record_type].load(instance.record_id);
    if (!info) continue;
    const snapshot = snapshotOf(instance);
    const stage = snapshot.stages[instance.current_stage_no - 1];
    const approverId = task.approver_account_id === null ? null : Number(task.approver_account_id);
    const reason: InboxTask['reason'] =
      approverId === null ? 'pool' : approverId === actor.accountId ? 'assigned' : condition.delegators.includes(approverId) ? 'stand_in' : 'assigned';
    items.push({
      taskId: task.id,
      instanceId: instance.id,
      recordType: instance.record_type,
      recordId: Number(instance.record_id),
      workflowType: instance.workflow_type,
      typeLabel: info.typeLabel,
      workflowName: snapshot.name,
      stageNo: instance.current_stage_no,
      stageCount: snapshot.stages.length,
      stageName: stage?.name ?? '',
      subject: { userId: info.userId, name: info.subjectName, employeeCode: info.subjectCode },
      summary: info.createdByName ? `${info.summary} · added by ${info.createdByName}` : info.summary,
      requestReason: info.requestReason,
      details: info.details,
      reason,
      standInFor: reason === 'stand_in' ? task.approver_label : null,
      via: task.via,
      dueAt: iso(task.due_at),
      createdAt: new Date(task.created_at).toISOString(),
    });
  }
  return { items, total: Number(count?.total ?? 0), page: options.page, pageSize: options.pageSize };
}

/** The request behind an inbox task, for the decide endpoints. */
export async function recordOfTask(taskId: number): Promise<{ recordType: RecordType; recordId: number } | null> {
  const row = await queryOne<RowDataPacket & { record_type: RecordType; record_id: number }>(
    'SELECT i.record_type, i.record_id FROM wf_tasks t JOIN wf_instances i ON i.id = t.instance_id WHERE t.id = ?',
    [taskId],
  );
  return row ? { recordType: row.record_type, recordId: Number(row.record_id) } : null;
}

/* -------------------------------------------------------------------------- */
/* One request's workflow                                                      */
/* -------------------------------------------------------------------------- */

/**
 * A request's workflow as it stands: the stages, every task and the full history, and
 * whether `actor` may act now. Null when the request has none (decided before the engine).
 * WHO may see it is the route's check (`canSeeWorkflow`).
 */
export async function workflowView(recordType: RecordType, recordId: number, actor: EngineActor | null): Promise<WorkflowView | null> {
  let instance = await instanceFor(recordType, recordId);
  if (!instance) {
    const info = await ADAPTERS[recordType].load(recordId);
    if (info?.status === 'pending') instance = await ensureInstance(recordType, recordId);
  }
  if (!instance) return null;
  const snapshot = snapshotOf(instance);
  const tasks = await query<TaskRow>('SELECT * FROM wf_tasks WHERE instance_id = ? ORDER BY stage_no, id', [instance.id]);
  const history = await query<RowDataPacket>(
    'SELECT id, stage_no, action, actor_name, comment, meta, created_at FROM wf_history WHERE instance_id = ? ORDER BY id LIMIT 200',
    [instance.id],
  );

  const info = await ADAPTERS[recordType].load(recordId);
  let canAct: WorkflowView['canAct'] = null;
  if (actor && instance.status === 'in_progress') {
    const own = actor.hrUserId !== null && info?.userId === actor.hrUserId;
    if (!own) {
      if (await actionableTask(null, instance, actor)) canAct = 'task';
      else if (holds(actor.permissions, OVERRIDE_PERMISSION)) canAct = 'override';
    }
  }

  const finished = instance.status !== 'in_progress';
  return {
    instanceId: instance.id,
    recordType,
    recordId,
    workflowType: instance.workflow_type,
    typeLabel: info?.typeLabel ?? builtInLabel(instance.workflow_type) ?? 'Request',
    workflowName: snapshot.name,
    version: instance.definition_version === null ? null : Number(instance.definition_version),
    status: instance.status,
    currentStageNo: instance.current_stage_no,
    stages: snapshot.stages.map((stage, index) => {
      const no = index + 1;
      const status =
        no < instance!.current_stage_no || (finished && instance!.status === 'approved' && no === instance!.current_stage_no)
          ? 'done'
          : no === instance!.current_stage_no
            ? finished
              ? 'skipped'
              : 'current'
            : finished
              ? 'skipped'
              : 'waiting';
      return { stageNo: no, name: stage.name, decision: stage.decision, status };
    }),
    tasks: tasks.map(
      (task): WorkflowTaskView => ({
        id: task.id,
        stageNo: task.stage_no,
        approverLabel: task.approver_label,
        via: task.via,
        status: task.status,
        dueAt: iso(task.due_at),
        actedAt: iso(task.acted_at),
        actedByName: task.acted_by_name,
        comment: task.comment,
      }),
    ),
    history: history.map(
      (entry): WorkflowHistoryEntry => ({
        id: Number(entry.id),
        stageNo: entry.stage_no === null ? null : Number(entry.stage_no),
        action: String(entry.action),
        actorName: entry.actor_name ?? null,
        comment: entry.comment ?? null,
        meta: typeof entry.meta === 'string' ? JSON.parse(entry.meta) : (entry.meta ?? null),
        createdAt: new Date(entry.created_at).toISOString(),
      }),
    ),
    canAct,
  };
}

/**
 * Whether `actor` holds a task on this pending request now (`task`), may decide it outside
 * the workflow (`override`), or neither. The HR app's team routes ask this first: a task
 * there is permission enough, whatever the team.
 */
export async function actorCanAct(recordType: RecordType, recordId: number, actor: EngineActor): Promise<'task' | 'override' | null> {
  const info = await ADAPTERS[recordType].load(recordId);
  if (!info || info.status !== 'pending') return null;
  if (actor.hrUserId !== null && info.userId === actor.hrUserId) return null;
  const instance = await ensureInstance(recordType, recordId);
  if (!instance || instance.status !== 'in_progress') return null;
  if (await actionableTask(null, instance, actor)) return 'task';
  return holds(actor.permissions, OVERRIDE_PERMISSION) ? 'override' : null;
}

/** Whether `actor` may see this request's workflow: theirs, an approver on it, or HR who can view the type. */
export async function canSeeWorkflow(recordType: RecordType, recordId: number, actor: EngineActor): Promise<boolean> {
  const info = await ADAPTERS[recordType].load(recordId);
  if (!info) return false;
  if (actor.hrUserId !== null && info.userId === actor.hrUserId) return true;
  if (holds(actor.permissions, ADAPTERS[recordType].viewPermission) || holds(actor.permissions, OVERRIDE_PERMISSION)) return true;
  if (actor.accountId === null) return false;
  const delegators = await delegatorsFor(actor.accountId);
  const ids = [actor.accountId, ...delegators];
  const task = await queryOne<RowDataPacket & { id: number }>(
    `SELECT t.id FROM wf_tasks t JOIN wf_instances i ON i.id = t.instance_id
      WHERE i.record_type = ? AND i.record_id = ? AND t.approver_account_id IN (${ids.map(() => '?').join(',')}) LIMIT 1`,
    [recordType, recordId, ...ids],
  );
  if (task) return true;
  // A pool they belong to.
  const pools = await query<RowDataPacket & { approver_permission: string }>(
    `SELECT DISTINCT t.approver_permission FROM wf_tasks t JOIN wf_instances i ON i.id = t.instance_id
      WHERE i.record_type = ? AND i.record_id = ? AND t.approver_permission IS NOT NULL`,
    [recordType, recordId],
  );
  return pools.some((pool) => holds(actor.permissions, pool.approver_permission));
}
