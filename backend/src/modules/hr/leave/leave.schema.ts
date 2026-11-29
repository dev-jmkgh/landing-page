import { z } from 'zod';
import { isoDateField, pageQuerySchema } from '../hr.schema';
import type { HalfDay, LeaveKind } from '../calendar/calendar.service';

/**
 * Leave vocabulary, request schemas and the records the API returns.
 *
 * Pure: no database, no config. The service and both routers import from here, and so
 * may a script, without dragging the pool in behind it.
 */

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                  */
/* -------------------------------------------------------------------------- */

export const LEAVE_KINDS = ['leave', 'wfh', 'field'] as const satisfies readonly LeaveKind[];
export const HALF_DAYS = ['none', 'first_half', 'second_half'] as const satisfies readonly HalfDay[];
export const LEAVE_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type LeaveStatus = (typeof LEAVE_STATUSES)[number];

/**
 * The rules an application is held to. Exported so the copy that explains a refusal
 * and the check that makes it read the same number.
 */
export const LEAVE_RULES = {
  /** Longest single request, in calendar days. Anything longer is a conversation with HR. */
  maxSpanDays: 60,
  /** How far back a request may start — the same window as an attendance correction. */
  maxBackdateDays: 30,
  /** How far ahead a request may start. */
  maxAheadDays: 365,
} as const;

/* -------------------------------------------------------------------------- */
/* Records                                                                     */
/* -------------------------------------------------------------------------- */

export type LeaveType = {
  id: number;
  name: string;
  code: string;
  kind: LeaveKind;
  /**
   * Compensatory leave (migration 038): a day off earned by working a full day on a weekly
   * off or holiday. Its requests name the day worked, its balance is the worked days not
   * yet used, and only an HR administrator decides it. Set by the migration, never by an
   * edit.
   */
  isCompOff: boolean;
  /**
   * Earned Leave (migration 039): no annual quota; 1 day is credited for each calendar month
   * worked with no loss of pay, and the balance is a running ledger (`hr_leave_ledger`),
   * carried forward. Days approved beyond it are unpaid. Set by the migration, never by an
   * edit.
   */
  monthlyAccrual: boolean;
  isPaid: boolean;
  /** Days a year. Null means UNTRACKED: no balance exists, and none is shown. */
  annualQuota: number | null;
  allowHalfDay: boolean;
  isActive: boolean;
  sortOrder: number;
};

/**
 * One employee's standing for one leave type in one calendar year.
 *
 * `entitled` and `available` are null — never 0 — when the type is untracked: "you have
 * no balance" and "you have used it all" are different statements, and only one of
 * them is true of a type HR has not set an entitlement for. `used` and `pending` are
 * always real counts, because the requests behind them exist either way.
 *
 * EARNED LEAVE is not a year's: it is the running ledger, carried forward, whatever `year`
 * says. `entitled` is everything credited or adjusted, `used` the paid days approved (net
 * of reversals), and `available` the ledger's balance — `entitled - used`. `pending` is NOT
 * taken off it: a pending request holds nothing, because days beyond the balance are
 * approved as unpaid rather than refused.
 *
 * The admin portal reads these. The employee's app is never sent a balance.
 */
export type LeaveBalance = {
  leaveType: LeaveType;
  year: number;
  tracked: boolean;
  entitled: number | null;
  used: number;
  pending: number;
  available: number | null;
};

/** The admin view adds the per-person override behind `entitled`, if there is one. */
export type LeaveBalanceWithAllocation = LeaveBalance & {
  allocation: { days: number; note: string | null; updatedAt: string | null } | null;
};

export type LeaveRequest = {
  id: number;
  userId: number;
  employeeName: string;
  employeeCode: string;
  leaveType: {
    id: number;
    name: string;
    code: string;
    kind: LeaveKind;
    isPaid: boolean;
    isCompOff: boolean;
    monthlyAccrual: boolean;
  };
  startDate: string;
  endDate: string;
  halfDay: HalfDay;
  /** Compensatory leave only: the weekly off or holiday worked to earn it. */
  compOffEarnedOn: string | null;
  /** Working days the request costs, fixed when it was raised (or when HR changed the dates). */
  days: number;
  /**
   * Earned Leave, once approved: the days paid from the balance and the days that are loss
   * of pay (`paidDays + unpaidDays = days`). The paid days come first; `unpaidFrom` is the
   * first unpaid working day. Null on every other request.
   */
  paidDays: number | null;
  unpaidDays: number | null;
  unpaidFrom: string | null;
  /** What the employee asked for, when HR approved different dates. Null otherwise. */
  requested: { startDate: string; endDate: string; halfDay: HalfDay; days: number } | null;
  reason: string;
  status: LeaveStatus;
  /** 'admin' (the admin portal) or 'manager' (a team manager in the app), once decided. */
  reviewerType: 'admin' | 'manager' | null;
  reviewerName: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  cancelledAt: string | null;
  /** 'on_behalf' when HR raised it for the employee (migration 044), with who did. */
  createdVia: 'self' | 'on_behalf';
  createdByName: string | null;
  createdAt: string;
  /** Whether the EMPLOYEE may still withdraw it: pending, or approved and not yet begun. */
  canCancel: boolean;
};

export type Holiday = { id: number; date: string; name: string; isOptional: boolean };

export const LEDGER_ENTRY_KINDS = ['credit', 'debit', 'reversal', 'adjustment'] as const;
export type LedgerEntryKind = (typeof LEDGER_ENTRY_KINDS)[number];

/**
 * One line of an Earned Leave account (migration 039).
 *
 *   credit      the month's day, written by the scheduler on the 1st of the next month
 *   debit       the paid days of an approved request (negative)
 *   reversal    those days given back when the approved leave was cancelled
 *   adjustment  an administrator's correction or opening balance, either sign
 */
export type LedgerEntry = {
  id: number;
  entryDate: string;
  kind: LedgerEntryKind;
  /** Signed: positive adds to the balance, negative takes from it. */
  days: number;
  /** The balance once this entry is counted (entries in date order, then id). */
  balanceAfter: number;
  /** Monthly credits: the month earned, `YYYY-MM`. */
  period: string | null;
  leaveRequestId: number | null;
  note: string | null;
  createdByName: string | null;
  createdAt: string;
};

/** What approving a request as it stands (or with the changes asked for) would do. */
export type ApprovalPreview = {
  startDate: string;
  endDate: string;
  halfDay: HalfDay;
  /** Working days the approved request would cost. */
  days: number;
  excluded: Array<{ date: string; reason: 'holiday' | 'weekly_off' | 'not_employed'; name?: string }>;
  /** Earned Leave: the balance before this approval, and how the days would be paid. Null otherwise. */
  balance: number | null;
  paidDays: number | null;
  unpaidDays: number | null;
  /** The most that may be paid: the days, or the balance if smaller. */
  maxPaidDays: number | null;
  /** Every reason the approval would be refused. Empty means it would go through. */
  problems: string[];
};

/**
 * A day worked that earns compensatory leave and is still free to use: a weekly off or a
 * holiday, finished, worked for at least the shift's full-day hours, and not named by
 * another pending or approved request.
 */
export type CompOffDay = {
  date: string;
  reason: 'weekly_off' | 'holiday';
  /** For a holiday, its name. */
  holidayName: string | null;
  workedMinutes: number;
  /** The shift's full-day minimum that day — what made it count. */
  requiredMinutes: number;
  /** The last date the day off may be taken. */
  useBy: string;
};

/* -------------------------------------------------------------------------- */
/* Field helpers                                                               */
/* -------------------------------------------------------------------------- */

/**
 * A real calendar date. The shared `isoDateField` checks the shape only, and
 * `2026-02-30` has the right shape — it would reach SQL and come back as NULL or as
 * March, depending on the server's mode.
 */
export const calendarDateField = isoDateField.refine((value) => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, 'Enter a real date.');

/** Leave is counted in whole and half days, never anything finer. */
const halfStepDays = (message: string) =>
  z
    .number({ invalid_type_error: message })
    .min(0, message)
    .max(365, message)
    .refine((value) => Number.isInteger(value * 2), 'Use whole or half days.');

const yearField = z.coerce.number().int().min(2000).max(2100);

/** An optional note on a decision. Blank — or null, as the website sends it — means none. */
export const decisionSchema = z.object({
  note: z
    .string()
    .trim()
    .max(500, 'Keep the note to 500 characters or fewer.')
    .nullish()
    .transform((value) => (value && value.length > 0 ? value : null)),
});
export type DecisionInput = z.infer<typeof decisionSchema>;

/* -------------------------------------------------------------------------- */
/* Employee schemas                                                            */
/* -------------------------------------------------------------------------- */

export const applySchema = z.object({
  leaveTypeId: z.coerce.number({ invalid_type_error: 'Choose a leave type.' }).int().positive('Choose a leave type.'),
  startDate: calendarDateField,
  endDate: calendarDateField,
  halfDay: z.enum(HALF_DAYS).default('none'),
  reason: z
    .string({ required_error: 'Say briefly why you need this.' })
    .trim()
    .min(3, 'Say briefly why you need this.')
    .max(500, 'Keep the reason to 500 characters or fewer.'),
  /*
   * Generated by the app once per submission and reused on every retry, so a request
   * sent twice over a flaky connection is one request.
   */
  clientKey: z.string().trim().min(8).max(64),
  /**
   * Compensatory leave only: the weekly off or holiday worked to earn this day off.
   * Ignored for every other type. `null` too, for a client that sends "none" that way.
   */
  compOffEarnedOn: calendarDateField.nullish(),
});
export type ApplyInput = z.infer<typeof applySchema>;

/** The same fields as an application, minus what only a submission needs. */
export const previewQuerySchema = z.object({
  leaveTypeId: z.coerce.number().int().positive(),
  startDate: calendarDateField,
  /** Defaults to the start date: a one-day request. */
  endDate: calendarDateField.optional(),
  halfDay: z.enum(HALF_DAYS).default('none'),
  compOffEarnedOn: calendarDateField.optional(),
});

/* -------------------------------------------------------------------------- */
/* HR applying for an employee (migration 044)                                 */
/* -------------------------------------------------------------------------- */

const employeeField = z.coerce
  .number({ invalid_type_error: 'Choose an employee.' })
  .int()
  .positive('Choose an employee.');

/** The employee's form, plus who it is for and whether to approve it at once. */
export const adminApplySchema = applySchema.extend({
  userId: employeeField,
  /** Needs `hrm.leave.approve` as well as `hrm.leave.create`. */
  approveNow: z.boolean().default(false),
  /** The decision note when approving at once. Blank means none. */
  note: z
    .string()
    .trim()
    .max(500, 'Keep the note to 500 characters or fewer.')
    .nullish()
    .transform((value) => (value && value.length > 0 ? value : null)),
});
export type AdminApplyInput = z.infer<typeof adminApplySchema>;

export const adminPreviewQuerySchema = previewQuerySchema.extend({ userId: employeeField });

export const employeeQuerySchema = z.object({ userId: employeeField });

export const yearQuerySchema = z.object({ year: yearField.optional() });

export const myRequestsQuerySchema = pageQuerySchema.extend({
  status: z.enum([...LEAVE_STATUSES, 'all']).default('all'),
});

/* -------------------------------------------------------------------------- */
/* Team schemas                                                                */
/* -------------------------------------------------------------------------- */

export const teamMembersQuerySchema = pageQuerySchema.extend({
  q: z.string().trim().max(120).optional(),
});

export const teamLeaveQuerySchema = pageQuerySchema.extend({
  status: z.enum([...LEAVE_STATUSES, 'all']).default('pending'),
  /**
   * decidable  work from home and field work — what the manager decides
   * leave      leave of every kind — HR decides it; the manager sees it to plan around
   * all        both (the default, and what app builds before 1.3.0 ask for)
   */
  scope: z.enum(['all', 'decidable', 'leave']).default('all'),
});

/* -------------------------------------------------------------------------- */
/* Admin schemas                                                               */
/* -------------------------------------------------------------------------- */

const leaveTypeFields = {
  name: z.string().trim().min(2, 'Name the leave type.').max(80, 'Keep the name to 80 characters or fewer.'),
  code: z
    .string()
    .trim()
    .transform((value) => value.toUpperCase())
    .pipe(z.string().regex(/^[A-Z0-9]{2,16}$/, 'Use 2 to 16 letters or digits, e.g. CL.')),
  kind: z.enum(LEAVE_KINDS),
  isPaid: z.boolean(),
  annualQuota: halfStepDays('Use a number of days from 0 to 365.').nullable(),
  allowHalfDay: z.boolean(),
  sortOrder: z.coerce.number().int().min(0).max(10_000),
  isActive: z.boolean(),
};

export const createLeaveTypeSchema = z.object({
  name: leaveTypeFields.name,
  code: leaveTypeFields.code,
  kind: leaveTypeFields.kind.default('leave'),
  isPaid: leaveTypeFields.isPaid.default(true),
  /* Omitted means untracked — the honest default for a type with no policy yet. */
  annualQuota: leaveTypeFields.annualQuota.default(null),
  allowHalfDay: leaveTypeFields.allowHalfDay.default(true),
  sortOrder: leaveTypeFields.sortOrder.default(0),
});
export type CreateLeaveTypeInput = z.infer<typeof createLeaveTypeSchema>;

/** Every field optional; `annualQuota: null` makes the type untracked. */
export const updateLeaveTypeSchema = z
  .object({
    name: leaveTypeFields.name.optional(),
    code: leaveTypeFields.code.optional(),
    kind: leaveTypeFields.kind.optional(),
    isPaid: leaveTypeFields.isPaid.optional(),
    annualQuota: leaveTypeFields.annualQuota.optional(),
    allowHalfDay: leaveTypeFields.allowHalfDay.optional(),
    sortOrder: leaveTypeFields.sortOrder.optional(),
    isActive: leaveTypeFields.isActive.optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'Change at least one field.',
    path: ['form'],
  });
export type UpdateLeaveTypeInput = z.infer<typeof updateLeaveTypeSchema>;

export const allocationQuerySchema = z.object({
  userId: z.coerce.number().int().positive(),
  year: yearField.optional(),
});

export const allocationSchema = z.object({
  userId: z.coerce.number().int().positive(),
  leaveTypeId: z.coerce.number().int().positive(),
  year: yearField,
  /** Null removes the override, so the type's annual quota applies again. */
  days: halfStepDays('Use a number of days from 0 to 365.').nullable(),
  note: z
    .string()
    .trim()
    .max(255, 'Keep the note to 255 characters or fewer.')
    .nullish()
    .transform((value) => (value && value.length > 0 ? value : null)),
});
export type AllocationInput = z.infer<typeof allocationSchema>;

/**
 * Approving from the admin portal, with the changes an administrator may make:
 *
 *   startDate / endDate  approve different dates from those asked for (fewer days, or
 *                        moved). Both or neither; not for compensatory leave.
 *   paidDays             Earned Leave only: how many of the days to pay from the balance.
 *                        Left out, as many as the balance covers. The rest is loss of pay.
 *
 * `.nullish()` throughout: the website sends `null` for a field left alone.
 */
export const approveSchema = z
  .object({
    note: z
      .string()
      .trim()
      .max(500, 'Keep the note to 500 characters or fewer.')
      .nullish()
      .transform((value) => (value && value.length > 0 ? value : null)),
    startDate: calendarDateField.nullish(),
    endDate: calendarDateField.nullish(),
    paidDays: z
      .number({ invalid_type_error: 'Enter a number of days.' })
      .int('Use whole days.')
      .min(0, 'Use 0 or more days.')
      .max(365, 'Use 365 days or fewer.')
      .nullish(),
  })
  .superRefine((value, context) => {
    if (!value.startDate !== !value.endDate) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [value.startDate ? 'endDate' : 'startDate'],
        message: 'Give both the first and the last day.',
      });
    }
  });
export type ApproveInput = z.infer<typeof approveSchema>;

/** The same changes as a query string, for the preview the approve dialog shows. */
export const approvalPreviewQuerySchema = z.object({
  startDate: calendarDateField.optional(),
  endDate: calendarDateField.optional(),
  paidDays: z.coerce.number().int().min(0).max(365).optional(),
});
export type ApprovalPreviewQuery = z.infer<typeof approvalPreviewQuerySchema>;

/** One employee's Earned Leave ledger, newest first, a page at a time. */
export const ledgerQuerySchema = pageQuerySchema.extend({
  userId: z.coerce.number().int().positive(),
});

/**
 * An administrator's adjustment: an opening balance carried over from before, or a
 * correction. Signed, in whole or half days, never zero; the note is required because
 * an adjustment with no reason cannot be checked later.
 */
export const ledgerAdjustmentSchema = z.object({
  userId: z.coerce.number().int().positive(),
  days: z
    .number({ invalid_type_error: 'Enter a number of days.', required_error: 'Enter a number of days.' })
    .min(-365, 'Use -365 to 365 days.')
    .max(365, 'Use -365 to 365 days.')
    .refine((value) => value !== 0, 'Use a number other than 0.')
    .refine((value) => Number.isInteger(value * 2), 'Use whole or half days.'),
  /** The day it takes effect. Defaults to today. */
  entryDate: calendarDateField.nullish(),
  note: z
    .string({ required_error: 'Say why the balance is being adjusted.' })
    .trim()
    .min(3, 'Say why the balance is being adjusted.')
    .max(255, 'Keep the note to 255 characters or fewer.'),
});
export type LedgerAdjustmentInput = z.infer<typeof ledgerAdjustmentSchema>;

export const adminRequestsQuerySchema = pageQuerySchema.extend({
  status: z.enum([...LEAVE_STATUSES, 'all']).default('all'),
  userId: z.coerce.number().int().positive().optional(),
  leaveTypeId: z.coerce.number().int().positive().optional(),
  /** Requests overlapping [from, to]. */
  from: calendarDateField.optional(),
  to: calendarDateField.optional(),
  q: z.string().trim().max(120).optional(),
});
export type AdminRequestsQuery = z.infer<typeof adminRequestsQuerySchema>;

export const holidaySchema = z.object({
  date: calendarDateField,
  name: z.string().trim().min(2, 'Name the holiday.').max(120, 'Keep the name to 120 characters or fewer.'),
  isOptional: z.boolean().default(false),
});

export const updateHolidaySchema = z
  .object({
    date: calendarDateField.optional(),
    name: z.string().trim().min(2, 'Name the holiday.').max(120).optional(),
    isOptional: z.boolean().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'Change at least one field.',
    path: ['form'],
  });
