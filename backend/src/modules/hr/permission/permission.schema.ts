import { z } from 'zod';
import { pageQuerySchema } from '../hr.schema';
import { calendarDateField } from '../leave/leave.schema';
import { clientKeyField } from '../requests/requests.schema';

/**
 * Permission: a few hours off within a working day (migration 044).
 *
 * Not leave. The day stays a working day: the employee works the rest of it, and the
 * approved minutes count as worked when the day is judged, so a two-hour permission
 * never turns a day into a half day or an absence (see `dayJudge.ts`). A permission
 * that starts at or before the shift's start also excuses a late arrival up to its end.
 *
 * HR sets how many minutes a month each employee may take (`permissionMinutesPerMonth`
 * in HR settings; 0 switches Permission off), and decides each request on the website,
 * as it decides leave.
 */

export const PERMISSION_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type PermissionStatus = (typeof PERMISSION_STATUSES)[number];

export const PERMISSION_RULES = {
  /** Shortest permission worth asking for. */
  minMinutes: 15,
  /** How far back — the same window as leave and attendance corrections. */
  maxBackdateDays: 30,
  /** How far ahead. A permission is planned days or weeks out, not months. */
  maxAheadDays: 90,
} as const;

/** `HH:MM`, 24-hour, the company's wall clock. */
export const timeOfDayField = z
  .string({ required_error: 'Enter a time.' })
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Enter the time as HH:MM.');

const reasonField = z
  .string({ required_error: 'Say briefly why you need this.' })
  .trim()
  .min(3, 'Say briefly why you need this.')
  .max(500, 'Keep the reason to 500 characters or fewer.');

/** The employee asking, in the app. */
export const permissionApplySchema = z.object({
  workDate: calendarDateField,
  startTime: timeOfDayField,
  endTime: timeOfDayField,
  reason: reasonField,
  clientKey: clientKeyField,
});
export type PermissionApplyInput = z.infer<typeof permissionApplySchema>;

/** The same fields, checked without asking — the app's "2h · would be accepted". */
export const permissionPreviewQuerySchema = z.object({
  workDate: calendarDateField,
  startTime: timeOfDayField,
  endTime: timeOfDayField,
});

export const myPermissionsQuerySchema = pageQuerySchema.extend({
  status: z.enum([...PERMISSION_STATUSES, 'all']).default('all'),
});

const optionalNote = z
  .string()
  .trim()
  .max(500, 'Keep the note to 500 characters or fewer.')
  .nullish()
  .transform((value) => (value && value.length > 0 ? value : null));

/** HR asking for an employee on the website — the same form, plus who, and "approve now". */
export const adminPermissionApplySchema = permissionApplySchema.extend({
  userId: z.coerce.number({ invalid_type_error: 'Choose an employee.' }).int().positive('Choose an employee.'),
  approveNow: z.boolean().default(false),
  /** The decision note when approving at once. */
  note: optionalNote,
});
export type AdminPermissionApplyInput = z.infer<typeof adminPermissionApplySchema>;

export const adminPermissionPreviewQuerySchema = permissionPreviewQuerySchema.extend({
  userId: z.coerce.number().int().positive(),
});

export const adminPermissionsQuerySchema = pageQuerySchema.extend({
  status: z.enum([...PERMISSION_STATUSES, 'all']).default('all'),
  userId: z.coerce.number().int().positive().optional(),
  q: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((value) => (value ? value : undefined)),
});

export const permissionDecisionSchema = z.object({ note: optionalNote });

export const permissionUsageQuerySchema = z.object({
  userId: z.coerce.number().int().positive(),
  /** `YYYY-MM`; the current month when left out. */
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM.')
    .optional(),
});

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
  /** 'on_behalf' when HR asked for it for the employee, with who did. */
  createdVia: 'self' | 'on_behalf';
  createdByName: string | null;
  createdAt: string;
  /** Whether the EMPLOYEE may still withdraw it: pending, or approved and not yet begun. */
  canCancel: boolean;
};

/** What the app needs to offer Permission at all. No balance: that is HR's to see. */
export type PermissionPolicy = {
  enabled: boolean;
  /** The company's monthly allowance, in minutes — the policy, not what is left of it. */
  monthlyMinutes: number;
};

/** One employee's month, for HR. */
export type PermissionUsage = {
  month: string;
  limitMinutes: number;
  approvedMinutes: number;
  pendingMinutes: number;
  /** May be negative if HR lowered the limit after approving. */
  availableMinutes: number;
};

export type PermissionPreview = {
  minutes: number;
  /** Every reason the request would be refused. Empty means it would be accepted. */
  problems: string[];
};
