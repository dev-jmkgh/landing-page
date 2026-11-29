import { adminRequest } from './api';
import type { HrPaginated } from './hr';
import { hrQuery, type HrEmployeeOption } from './hrLeave';
import type { ApproveWorkflowResult } from './hrWorkflow';

/**
 * Permission — a few hours off within a working day — and raising things for an employee
 * (`/api/admin/hr/permission-requests`, `/on-behalf/employees`).
 *
 * Mirrored by hand from `backend/src/modules/hr/permission/permission.schema.ts` and
 * `backend/src/modules/hr/onBehalf.ts`. Every call goes through `adminRequest`, so the
 * cookie session and the CSRF header on writes stay in one place.
 */

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                  */
/* -------------------------------------------------------------------------- */

export const PERMISSION_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type PermissionStatus = (typeof PERMISSION_STATUSES)[number];

export const PERMISSION_STATUS_LABELS: Record<PermissionStatus, string> = {
  pending: 'Pending',
  approved: 'Approved',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};

export const PERMISSION_STATUS_TONE: Record<PermissionStatus, 'progress' | 'good' | 'bad' | 'neutral'> = {
  pending: 'progress',
  approved: 'good',
  rejected: 'bad',
  cancelled: 'neutral',
};

/** The rules the server applies, said up front in the form. */
export const PERMISSION_RULES = {
  minMinutes: 15,
  maxBackdateDays: 30,
  maxAheadDays: 90,
} as const;

/** Who filled a request in: the employee in the app, or HR on the website for them. */
export type CreatedVia = 'self' | 'on_behalf';

/* -------------------------------------------------------------------------- */
/* Records                                                                     */
/* -------------------------------------------------------------------------- */

export type PermissionRequest = {
  id: number;
  userId: number;
  employeeName: string;
  employeeCode: string;
  workDate: string;
  /** `HH:MM`, the company's wall clock on `workDate`. */
  startTime: string;
  endTime: string;
  minutes: number;
  reason: string;
  status: PermissionStatus;
  reviewerType: 'admin' | 'manager' | null;
  reviewerName: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  cancelledAt: string | null;
  createdVia: CreatedVia;
  createdByName: string | null;
  createdAt: string;
  /** Whether the EMPLOYEE may still withdraw it. */
  canCancel: boolean;
};

/** One employee's month: the allowance, what is approved and asked for, and what is left. */
export type PermissionUsage = {
  month: string;
  limitMinutes: number;
  approvedMinutes: number;
  pendingMinutes: number;
  /** May be negative if the allowance was lowered after approving. */
  availableMinutes: number;
};

export type PermissionPreview = {
  minutes: number;
  /** Every reason it would be refused. Empty means it would be accepted. */
  problems: string[];
};

export type PermissionQuery = {
  status?: PermissionStatus | 'all';
  userId?: number;
  q?: string;
  page?: number;
  pageSize?: number;
};

/** What raising a request for an employee answers. */
export type RaisedResult<T> = {
  request: T;
  deduplicated: boolean;
  /** Raised, but "approve now" was refused: it is waiting for a decision, and this says why. */
  approvalError?: string | null;
};

/* -------------------------------------------------------------------------- */
/* API                                                                         */
/* -------------------------------------------------------------------------- */

const BASE = '/admin/hr';

/** A decision or approve-now note for the body, or nothing when blank. */
export function noteField(note: string | null | undefined): { note?: string } {
  const trimmed = (note ?? '').trim();
  return trimmed ? { note: trimmed } : {};
}

export const permissionAdminApi = {
  /** The queue: pending first (oldest first), then everything decided. */
  list: (query: PermissionQuery, signal?: AbortSignal) =>
    adminRequest<HrPaginated<PermissionRequest>>(`${BASE}/permission-requests${hrQuery(query)}`, { signal }),

  /** Just the pending count, for the badge. */
  pendingCount: (signal?: AbortSignal) =>
    adminRequest<{ pending: number }>(`${BASE}/permission-requests/count`, { signal }).then((r) => r.pending),

  /** One employee's month (`YYYY-MM`; the current month when left out). */
  usage: (userId: number, month: string | undefined, signal?: AbortSignal) =>
    adminRequest<{ usage: PermissionUsage }>(`${BASE}/permission-requests/usage${hrQuery({ userId, month })}`, {
      signal,
    }).then((r) => r.usage),

  /** What asking for this employee would do, and every reason it would be refused. */
  preview: (
    query: { userId: number; workDate: string; startTime: string; endTime: string },
    signal?: AbortSignal,
  ) => adminRequest<PermissionPreview>(`${BASE}/permission-requests/preview${hrQuery(query)}`, { signal }),

  /** Asks for permission for an employee; `approveNow` needs the approve permission as well. */
  create: (body: {
    userId: number;
    workDate: string;
    startTime: string;
    endTime: string;
    reason: string;
    clientKey: string;
    approveNow: boolean;
    note?: string;
  }) =>
    adminRequest<RaisedResult<PermissionRequest>>(`${BASE}/permission-requests`, { method: 'POST', body }),

  /** Through its approval workflow: `workflow.outcome` other than `final` leaves it pending. */
  approve: (id: number, note?: string | null) =>
    adminRequest<{ request: PermissionRequest; workflow?: ApproveWorkflowResult }>(
      `${BASE}/permission-requests/${id}/approve`,
      { method: 'POST', body: noteField(note) },
    ),

  reject: (id: number, note?: string | null) =>
    adminRequest<{ request: PermissionRequest }>(`${BASE}/permission-requests/${id}/reject`, {
      method: 'POST',
      body: noteField(note),
    }).then((r) => r.request),
};

/**
 * The employee picker for raising something on someone's behalf: approved, not deleted, in
 * name order, one page at a time. Needs any of the four "create" permissions, or
 * `hrm.hierarchy.manage` (choosing a department head) — not the directory's view permission.
 */
export const onBehalfApi = {
  employees: (query: { q?: string; page?: number; pageSize?: number }, signal?: AbortSignal) =>
    adminRequest<HrPaginated<HrEmployeeOption>>(`${BASE}/on-behalf/employees${hrQuery(query)}`, { signal }),
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A key for one submission, made once per dialog and reused on every retry, so a request
 * sent twice over a flaky connection is one request on the server.
 */
export function newClientKey(): string {
  const cryptoApi = typeof crypto !== 'undefined' ? crypto : undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
  const bytes = new Uint8Array(16);
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') cryptoApi.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** `90` → "1h 30m", `120` → "2h", `45` → "45m", `-30` → "-30m". */
export function formatMinutes(minutes: number): string {
  const sign = minutes < 0 ? '-' : '';
  const value = Math.abs(Math.round(minutes));
  const hours = Math.floor(value / 60);
  const rest = value % 60;
  if (hours === 0) return `${sign}${rest}m`;
  return `${sign}${rest === 0 ? `${hours}h` : `${hours}h ${rest}m`}`;
}

/** The most HR settings accepts for the monthly allowance: 40 hours. */
export const PERMISSION_ALLOWANCE_MAX_MINUTES = 2400;

/** An allowance as HR reads it: "4h", "3h 30m", "0h" (switched off). */
export function formatAllowance(minutes: number): string {
  return minutes === 0 ? '0h' : formatMinutes(minutes);
}

/**
 * Whole minutes from what HR types for the monthly allowance — "4h", "3h 30m", "3:30",
 * "90m", or a bare number of hours ("4", "1.5") — or null when it is none of those.
 */
export function parseAllowance(text: string): number | null {
  const value = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!value) return null;

  let minutes: number | null = null;
  const hoursAndMinutes = /^(\d+(?:\.\d+)?) ?h(?:ours?|rs?)?(?: ?(\d+) ?m(?:in(?:ute)?s?)?)?$/.exec(value);
  const onlyMinutes = /^(\d+) ?m(?:in(?:ute)?s?)?$/.exec(value);
  const clock = /^(\d+):([0-5]\d)$/.exec(value);
  const bareHours = /^\d+(?:\.\d+)?$/.exec(value);

  if (hoursAndMinutes) minutes = Number(hoursAndMinutes[1]) * 60 + Number(hoursAndMinutes[2] ?? 0);
  else if (onlyMinutes) minutes = Number(onlyMinutes[1]);
  else if (clock) minutes = Number(clock[1]) * 60 + Number(clock[2]);
  else if (bareHours) minutes = Number(bareHours[0]) * 60;

  if (minutes === null || !Number.isFinite(minutes)) return null;
  // "1.33" hours is not a whole number of minutes: the nearest one is meant.
  const whole = Math.round(minutes);
  return whole >= 0 && whole <= PERMISSION_ALLOWANCE_MAX_MINUTES ? whole : null;
}

/** Minutes between two `HH:MM` times, or null when either is not a time. */
export function minutesBetween(start: string, end: string): number | null {
  const parse = (value: string) => {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  };
  const from = parse(start);
  const to = parse(end);
  return from === null || to === null ? null : to - from;
}

/** The problems a 400 carried in `details.problems`, if any. */
export function problemsOf(details: Record<string, unknown> | undefined): string[] {
  const problems = details?.problems;
  return Array.isArray(problems) ? problems.filter((item): item is string => typeof item === 'string') : [];
}
