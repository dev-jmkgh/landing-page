import { queryOne, type RowDataPacket } from '../../../db/pool';
import { badRequest } from '../../../utils/httpError';
import {
  approve as approveRegularisation,
  reject as rejectRegularisation,
  type Reviewer,
} from '../attendance/regularisation.service';
import { dayCount, decideLeave, humanDate, humanRange, type ApprovalChanges } from '../leave/leave.service';
import { decidePermission, durationText } from '../permission/permission.service';
import { answerText, formFacts, parseAnswers } from '../requests/requestTypes';
import { decideTypedRequest } from '../requests/requests.service';
import type { WorkflowFacts } from './workflow.definitions';
import { WORKFLOW_TYPE_LABELS, type RecordType, type WorkflowType } from './workflow.schema';

/**
 * What the engine needs from each kind of request: what it is, and what approving or
 * rejecting it DOES. The engine decides WHO; these call the request type's own decision
 * code, untouched — `decideLeave` with its partial approvals and Earned Leave ledger, the
 * correction's attendance write, the permission's day re-judging.
 */

export type RecordInfo = {
  recordType: RecordType;
  recordId: number;
  /** The record's own status; the engine acts only on 'pending'. */
  status: string;
  userId: number;
  subjectName: string;
  subjectCode: string;
  workflowType: WorkflowType;
  /** What it is, for people: "Leave", or a request type's own name. */
  typeLabel: string;
  facts: WorkflowFacts;
  /** One line for the inbox. */
  summary: string;
  /** Why they asked, in their words — what an approver decides on. */
  requestReason: string | null;
  /** More the approver needs, by type: a correction's asked-for times, a half day. */
  details: Array<{ label: string; value: string }>;
  /** Who raised it, when HR did for the employee. */
  createdByName: string | null;
};

type Adapter = {
  load(id: number): Promise<RecordInfo | null>;
  approve(id: number, reviewer: Reviewer, note: string | null, changes?: ApprovalChanges): Promise<void>;
  reject(id: number, reviewer: Reviewer, note: string | null): Promise<void>;
  /** The permission that lets someone see the record and its workflow on the website. */
  viewPermission: string;
};

const SUBJECT = 'u.name AS subject_name, u.employee_code AS subject_code, u.department_id, u.employment_status';

const leaveAdapter: Adapter = {
  viewPermission: 'hrm.leave.view',
  async load(id) {
    const row = await queryOne<RowDataPacket>(
      `SELECT r.id, r.status, r.user_id, r.leave_type_id, r.half_day, r.days, r.created_via, r.created_by_name, r.reason,
              DATE_FORMAT(r.comp_off_earned_on, '%Y-%m-%d') AS comp_off_earned_on,
              DATE_FORMAT(r.start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(r.end_date, '%Y-%m-%d') AS end_date,
              t.kind, t.name AS type_name, ${SUBJECT}
         FROM hr_leave_requests r JOIN hr_leave_types t ON t.id = r.leave_type_id JOIN hr_users u ON u.id = r.user_id
        WHERE r.id = ?`,
      [id],
    );
    if (!row) return null;
    const days = Math.round(Number(row.days) * 10) / 10;
    const workflowType = row.kind === 'wfh' ? 'wfh' : row.kind === 'field' ? 'field' : 'leave';
    return {
      recordType: 'leave_request',
      recordId: id,
      status: String(row.status),
      userId: Number(row.user_id),
      subjectName: String(row.subject_name),
      subjectCode: String(row.subject_code),
      workflowType,
      typeLabel: WORKFLOW_TYPE_LABELS[workflowType],
      facts: {
        leave_type_id: Number(row.leave_type_id),
        days,
        half_day: row.half_day !== 'none',
        department_id: row.department_id === null ? null : Number(row.department_id),
        employment_status: row.employment_status ?? null,
        created_on_behalf: row.created_via === 'on_behalf',
      },
      summary: `${row.type_name} · ${humanRange(String(row.start_date), String(row.end_date))} · ${dayCount(days)}`,
      requestReason: row.reason ?? null,
      details: [
        ...(row.half_day !== 'none'
          ? [{ label: 'Half day', value: row.half_day === 'first_half' ? 'First half' : 'Second half' }]
          : []),
        ...(row.comp_off_earned_on ? [{ label: 'For working on', value: humanDate(String(row.comp_off_earned_on)) }] : []),
      ],
      createdByName: row.created_via === 'on_behalf' ? (row.created_by_name ?? 'HR') : null,
    };
  },
  async approve(id, reviewer, note, changes) {
    await decideLeave(id, 'approve', reviewer, note, changes ?? {});
  },
  async reject(id, reviewer, note) {
    await decideLeave(id, 'reject', reviewer, note);
  },
};

const correctionAdapter: Adapter = {
  viewPermission: 'hrm.corrections.view',
  async load(id) {
    const row = await queryOne<RowDataPacket>(
      `SELECT r.id, r.status, r.user_id, r.created_via, r.created_by_name, r.reason,
              DATE_FORMAT(CONVERT_TZ(r.requested_check_in_at, '+00:00', '+05:30'), '%H:%i') AS check_in,
              DATE_FORMAT(CONVERT_TZ(r.requested_check_out_at, '+00:00', '+05:30'), '%H:%i') AS check_out,
              DATE_FORMAT(r.work_date, '%Y-%m-%d') AS work_date, ${SUBJECT}
         FROM hr_regularisations r JOIN hr_users u ON u.id = r.user_id WHERE r.id = ?`,
      [id],
    );
    if (!row) return null;
    return {
      recordType: 'regularisation',
      recordId: id,
      status: String(row.status),
      userId: Number(row.user_id),
      subjectName: String(row.subject_name),
      subjectCode: String(row.subject_code),
      workflowType: 'attendance_correction',
      typeLabel: WORKFLOW_TYPE_LABELS.attendance_correction,
      facts: {
        department_id: row.department_id === null ? null : Number(row.department_id),
        employment_status: row.employment_status ?? null,
        created_on_behalf: row.created_via === 'on_behalf',
      },
      summary: `Attendance correction for ${humanDate(String(row.work_date))}`,
      requestReason: row.reason ?? null,
      details: [
        ...(row.check_in ? [{ label: 'Check-in asked for', value: String(row.check_in) }] : []),
        ...(row.check_out ? [{ label: 'Check-out asked for', value: String(row.check_out) }] : []),
      ],
      createdByName: row.created_via === 'on_behalf' ? (row.created_by_name ?? 'HR') : null,
    };
  },
  async approve(id, reviewer, note) {
    const result = await approveRegularisation(id, reviewer, note);
    if (!result.ok) throw badRequest(result.message);
  },
  async reject(id, reviewer, note) {
    const result = await rejectRegularisation(id, reviewer, note);
    if (!result.ok) throw badRequest(result.message);
  },
};

const permissionAdapter: Adapter = {
  viewPermission: 'hrm.permission.view',
  async load(id) {
    const row = await queryOne<RowDataPacket>(
      `SELECT p.id, p.status, p.user_id, p.minutes, p.created_via, p.created_by_name, p.reason,
              DATE_FORMAT(p.work_date, '%Y-%m-%d') AS work_date,
              TIME_FORMAT(p.start_time, '%H:%i') AS start_time, TIME_FORMAT(p.end_time, '%H:%i') AS end_time, ${SUBJECT}
         FROM hr_permission_requests p JOIN hr_users u ON u.id = p.user_id WHERE p.id = ?`,
      [id],
    );
    if (!row) return null;
    return {
      recordType: 'permission_request',
      recordId: id,
      status: String(row.status),
      userId: Number(row.user_id),
      subjectName: String(row.subject_name),
      subjectCode: String(row.subject_code),
      workflowType: 'permission',
      typeLabel: WORKFLOW_TYPE_LABELS.permission,
      facts: {
        minutes: Number(row.minutes),
        department_id: row.department_id === null ? null : Number(row.department_id),
        employment_status: row.employment_status ?? null,
        created_on_behalf: row.created_via === 'on_behalf',
      },
      summary: `Permission · ${row.start_time}–${row.end_time} on ${humanDate(String(row.work_date))} · ${durationText(
        Number(row.minutes),
      )}`,
      requestReason: row.reason ?? null,
      details: [],
      createdByName: row.created_via === 'on_behalf' ? (row.created_by_name ?? 'HR') : null,
    };
  },
  async approve(id, reviewer, note) {
    await decidePermission(id, 'approve', reviewer, note);
  },
  async reject(id, reviewer, note) {
    await decidePermission(id, 'reject', reviewer, note);
  },
};

/**
 * An HR request of a type with approval steps (migration 046). `pending` while its steps
 * run; approving hands it to HR or completes it, as its type says (`decideTypedRequest`).
 */
const hrRequestAdapter: Adapter = {
  viewPermission: 'hrm.requests.view',
  async load(id) {
    const row = await queryOne<RowDataPacket>(
      `SELECT r.id, r.status, r.user_id, r.request_type_id, r.subject, r.details, r.answers, r.created_via, r.created_by_name,
              t.name AS type_name, ${SUBJECT}
         FROM hr_requests r JOIN hr_users u ON u.id = r.user_id
         LEFT JOIN hr_request_types t ON t.id = r.request_type_id
        WHERE r.id = ?`,
      [id],
    );
    if (!row) return null;
    const answers = parseAnswers(row.answers);
    const typeName = row.type_name ? String(row.type_name) : 'HR request';
    const shown = answers.filter((answer) => answer.value !== null);
    return {
      recordType: 'hr_request',
      recordId: id,
      status: String(row.status),
      userId: Number(row.user_id),
      subjectName: String(row.subject_name),
      subjectCode: String(row.subject_code),
      workflowType: `request:${Number(row.request_type_id ?? 0)}`,
      typeLabel: typeName,
      facts: {
        department_id: row.department_id === null ? null : Number(row.department_id),
        employment_status: row.employment_status ?? null,
        created_on_behalf: row.created_via === 'on_behalf',
        ...formFacts(answers),
      },
      // The type, and the first answers or the subject: "Salary advance · Amount 25,000".
      summary: [
        typeName,
        ...(shown.length > 0
          ? shown.slice(0, 2).map((answer) => `${answer.label} ${answerText(answer)}`)
          : row.subject && row.subject !== typeName
            ? [String(row.subject)]
            : []),
      ].join(' · '),
      requestReason: row.details ?? null,
      details: shown.slice(0, 12).map((answer) => ({ label: answer.label, value: answerText(answer) })),
      createdByName: row.created_via === 'on_behalf' ? (row.created_by_name ?? 'HR') : null,
    };
  },
  async approve(id, reviewer, note) {
    await decideTypedRequest(id, 'approve', reviewer, note);
  },
  async reject(id, reviewer, note) {
    await decideTypedRequest(id, 'reject', reviewer, note);
  },
};

export const ADAPTERS: Record<RecordType, Adapter> = {
  leave_request: leaveAdapter,
  regularisation: correctionAdapter,
  permission_request: permissionAdapter,
  hr_request: hrRequestAdapter,
};

/** The tables, for the sweeps that look for requests without a workflow. */
export const RECORD_TABLES: Record<RecordType, string> = {
  leave_request: 'hr_leave_requests',
  regularisation: 'hr_regularisations',
  permission_request: 'hr_permission_requests',
  hr_request: 'hr_requests',
};
