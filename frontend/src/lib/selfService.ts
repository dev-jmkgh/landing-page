import { adminRequest, apiBaseUrl, type SelfServiceHr } from './api';

/**
 * HR self-service on the website ("My HR", phase 7) and the one approval inbox.
 *
 * My HR is the HR app's own API — `/api/hr/*` — answered for the website session as the
 * signed-in person's HR profile. Everything here acts on that person: no call can name
 * anybody else, so another employee's record is simply "not found". Writes carry the
 * CSRF header like every other admin call, which is why this goes through `adminRequest`.
 *
 * The shapes are mirrored by hand from the HR app (`hr-management-mob-apk/src/types/*`),
 * which mirrors the server. A field appears here only when the server sends it. There is
 * no leave balance and no Permission balance anywhere: those are for HR to see, and the
 * server sends the employee none.
 *
 * The approval inbox (`/api/approvals`) is for everyone who approves — managers on their
 * HR profile, and HR staff with or without one.
 */

export type { SelfServiceHr };
export type SelfService = { hr: SelfServiceHr | null };

/* -------------------------------------------------------------------------- */
/* Envelope and helpers                                                        */
/* -------------------------------------------------------------------------- */

/** Every HR list: one page and the total. There is no page count. */
export type Page<T> = { items: T[]; total: number; page: number; pageSize: number };

export function pagesIn(page: { total: number; pageSize: number }): number {
  return Math.max(1, Math.ceil(page.total / Math.max(1, page.pageSize)));
}

type QueryValue = string | number | boolean | null | undefined;

/** A query string. Blank and `all` values are left out, so the server's default applies. */
function query(params: Record<string, QueryValue>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === 'all') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

/**
 * A key for one submission: made for the first attempt and reused for every retry of the
 * same content, so a request sent twice over a bad connection is still one request.
 */
export function newClientKey(): string {
  const cryptoApi = typeof crypto !== 'undefined' ? crypto : undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
  const bytes = new Uint8Array(16);
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') cryptoApi.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A file link from the server (`/hr/files/<token>`) as a full address on the API. */
export function fileLinkUrl(path: string): string {
  return `${apiBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`;
}

/* -------------------------------------------------------------------------- */
/* Who raised it                                                               */
/* -------------------------------------------------------------------------- */

/** The employee raised it (`self`), or HR raised it for them (`on_behalf`). */
export type CreatedVia = 'self' | 'on_behalf';

export type CreatedBy = {
  createdVia?: CreatedVia;
  /** Who raised it for the employee; null when they did it themselves. */
  createdByName?: string | null;
};

/* -------------------------------------------------------------------------- */
/* The person                                                                  */
/* -------------------------------------------------------------------------- */

/** `GET /hr/auth/me` — the parts My HR reads. */
export type MyProfile = {
  id: number;
  employeeCode: string;
  name: string;
  email: string;
  phone: string | null;
  departmentName: string | null;
  designationName: string | null;
  managerName: string | null;
  joiningDate: string | null;
  dateOfBirth: string | null;
  address: string | null;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
};

/* -------------------------------------------------------------------------- */
/* Attendance                                                                  */
/* -------------------------------------------------------------------------- */

export type WorkMode = 'office' | 'remote' | 'field';
export type AttendanceStatus = 'present' | 'late' | 'half_day' | 'absent' | 'on_leave';

export type AttendanceSession = {
  id: number;
  startedAt: string;
  endedAt: string | null;
  minutes: number | null;
  source: 'app' | 'regularisation' | 'admin';
  autoClosed: boolean;
};

/** One day, rolled up from its sessions by the server. */
export type AttendanceDay = {
  id: number | null;
  workDate: string;
  /** The first check-in of the day. */
  checkedInAt: string | null;
  /** The last check-out, or null while a session is open. */
  checkedOutAt: string | null;
  /** Null until something has closed: "still working" is not "worked nothing". */
  workedMinutes: number | null;
  breakMinutes: number;
  lateMinutes: number;
  earlyMinutes: number;
  status: AttendanceStatus;
  workMode: WorkMode;
  shiftStartsAt: string | null;
  shiftEndsAt: string | null;
  completedSessions: number;
  openSessionStartedAt: string | null;
  missingPunch: boolean;
  /** In right now, or out for now, while the day is not over. Null once it is. */
  liveStatus: 'checked_in' | 'checked_out' | null;
  sessions: AttendanceSession[];
};

export type Assignment = {
  workMode: WorkMode;
  geofenced: boolean;
  location: { id: number; name: string } | null;
  shift: { id: number; name: string; startsAt: string; endsAt: string } | null;
  /** An approved work-from-home or field-work request covers today. */
  dayOverride: 'wfh' | 'field' | null;
};

export type TodayResult = {
  day: AttendanceDay | null;
  assignment: Assignment;
  missingPunch: { workDate: string } | null;
};

export type CalendarDayStatus =
  | 'present'
  | 'late'
  | 'half_day'
  | 'absent'
  | 'on_leave'
  | 'holiday'
  | 'weekly_off'
  | 'upcoming'
  | 'untracked'
  | 'not_employed'
  | 'checked_in'
  | 'checked_out'
  | 'yet_to_check_in';

export type CalendarLeave = {
  requestId: number;
  leaveTypeId: number;
  typeName: string;
  typeCode: string;
  kind: LeaveKind;
  isPaid: boolean;
  halfDay: HalfDay;
  status: 'approved' | 'pending';
};

export type CalendarDay = {
  date: string;
  weekday: 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat';
  isToday: boolean;
  employed: boolean;
  weeklyOff: boolean;
  holiday: { id: number; name: string; isOptional: boolean } | null;
  leave: CalendarLeave | null;
  pendingLeave: CalendarLeave | null;
  attendance: {
    status: AttendanceStatus;
    workedMinutes: number | null;
    lateMinutes: number;
    earlyMinutes: number;
    missingPunch: boolean;
    flagged: boolean;
    checkedInAt: string | null;
    checkedOutAt: string | null;
    workMode: WorkMode;
  } | null;
  status: CalendarDayStatus;
};

export type RegularisationStatus = 'pending' | 'approved' | 'rejected';

/** An attendance correction the employee asked for. */
export type Regularisation = CreatedBy & {
  id: number;
  workDate: string;
  requestedCheckInAt: string | null;
  requestedCheckOutAt: string | null;
  reason: string;
  status: RegularisationStatus;
  reviewedAt: string | null;
  reviewNote: string | null;
  reviewerName: string | null;
  createdAt: string;
};

export type RegularisationInput = {
  workDate: string;
  /** `HH:MM`, company time on `workDate`. */
  checkInAt: string | null;
  checkOutAt: string | null;
  reason: string;
};

/* -------------------------------------------------------------------------- */
/* Leave                                                                       */
/* -------------------------------------------------------------------------- */

export type LeaveKind = 'leave' | 'wfh' | 'field';
export type HalfDay = 'none' | 'first_half' | 'second_half';
export type LeaveStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export type LeaveType = {
  id: number;
  name: string;
  code: string;
  kind: LeaveKind;
  /** Compensatory leave: one whole day, for a weekly off or holiday worked. */
  isCompOff: boolean;
  monthlyAccrual: boolean;
  isPaid: boolean;
  allowHalfDay: boolean;
  isActive: boolean;
  sortOrder: number;
};

export type LeaveRequest = CreatedBy & {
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
  /** The dates approved; `requested` holds what was asked for when they differ. */
  startDate: string;
  endDate: string;
  halfDay: HalfDay;
  compOffEarnedOn: string | null;
  /** Working days the request costs, worked out by the server. */
  days: number;
  paidDays: number | null;
  unpaidDays: number | null;
  unpaidFrom: string | null;
  requested: { startDate: string; endDate: string; halfDay: HalfDay; days: number } | null;
  reason: string;
  status: LeaveStatus;
  reviewerType: 'admin' | 'manager' | null;
  reviewerName: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  cancelledAt: string | null;
  createdAt: string;
  /** Whether it may still be withdrawn. The server decides. */
  canCancel: boolean;
};

export type Holiday = { id: number; date: string; name: string; isOptional: boolean };

export type CompOffDay = {
  date: string;
  reason: 'weekly_off' | 'holiday';
  holidayName: string | null;
  workedMinutes: number;
  requiredMinutes: number;
  /** The last date the day off may be taken. */
  useBy: string;
};

export type ExcludedDay = {
  date: string;
  reason: 'holiday' | 'weekly_off' | 'not_employed';
  name?: string;
};

/** What an application would cost, and every reason it would be refused. */
export type LeavePreview = {
  days: number;
  excluded: ExcludedDay[];
  problems: string[];
};

export type LeaveDraft = {
  leaveTypeId: number;
  startDate: string;
  endDate: string;
  halfDay: HalfDay;
  compOffEarnedOn?: string;
};

export type LeaveApplyBody = LeaveDraft & { reason: string; clientKey: string };

/* -------------------------------------------------------------------------- */
/* Permission                                                                  */
/* -------------------------------------------------------------------------- */

export type PermissionStatus = LeaveStatus;

/** Whether Permission is offered, and the company's monthly allowance — never what is left. */
export type PermissionPolicy = { enabled: boolean; monthlyMinutes: number };

export type PermissionRequest = CreatedBy & {
  id: number;
  userId: number;
  employeeName: string;
  employeeCode: string;
  workDate: string;
  /** `HH:MM`, company time. */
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
  createdAt: string;
  canCancel: boolean;
};

export type PermissionDraft = { workDate: string; startTime: string; endTime: string };
export type PermissionPreview = { minutes: number; problems: string[] };

/* -------------------------------------------------------------------------- */
/* HR requests and documents                                                   */
/* -------------------------------------------------------------------------- */

export type HrRequestCategory = 'profile_update' | 'letter' | 'payroll' | 'attendance' | 'leave' | 'it' | 'other';
/** `pending`: waiting for its approval steps. `approved`: approved, and that completes it. */
export type HrRequestStatus = 'pending' | 'open' | 'in_progress' | 'approved' | 'resolved' | 'rejected' | 'cancelled';
export type HrRequestStatusFilter = HrRequestStatus | 'active' | 'closed' | 'all';

export type FormFieldKind = 'text' | 'long_text' | 'number' | 'date' | 'yes_no' | 'choice';

/** One question on a request type's form; answers are sent by `key`. */
export type FormField = {
  key: string;
  label: string;
  kind: FormFieldKind;
  required: boolean;
  options: string[];
  hint: string | null;
};

/** `GET /hr/requests/types` — what the person can ask for ("Profile update" is not among them). */
export type RequestTypeOption = {
  id: number;
  name: string;
  description: string | null;
  category: HrRequestCategory;
  isSystem: boolean;
  fields: FormField[];
  /** It is approved first (by whoever HR's workflow for it names) before it is done or HR takes it. */
  needsApproval: boolean;
  afterApproval: 'hr' | 'done';
};

/** One answer, as asked; `text` is ready to show ("25,000", "Yes", "3 Dec 2026", "—"). */
export type HrRequestAnswer = {
  key: string;
  label: string;
  kind: FormFieldKind;
  value: string | number | boolean | null;
  text: string;
};

/** The new values asked for; only the keys present are changes, `null` asks to clear one. */
export type ProfileUpdatePayload = {
  phone?: string | null;
  address?: string | null;
  emergencyContactName?: string | null;
  emergencyContactPhone?: string | null;
  dateOfBirth?: string;
};

export type ProfileUpdateField = keyof ProfileUpdatePayload;

export type HrRequest = CreatedBy & {
  id: number;
  userId: number;
  employeeName: string;
  employeeCode: string;
  category: HrRequestCategory;
  /** What the request is: its type's name ("Salary advance", "Letter"). */
  requestTypeId: number | null;
  typeName: string;
  subject: string;
  details: string | null;
  answers: HrRequestAnswer[];
  /** It went through approval steps: its progress is shown. */
  hasApproval: boolean;
  payload: ProfileUpdatePayload | null;
  status: HrRequestStatus;
  resolvedByName: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  lastActivityAt: string;
  createdAt: string;
  commentCount: number;
  canCancel: boolean;
};

export type HrRequestComment = {
  id: number;
  authorType: 'employee' | 'admin' | 'system';
  authorName: string | null;
  body: string | null;
  statusFrom: HrRequestStatus | null;
  statusTo: HrRequestStatus | null;
  createdAt: string;
};

export type HrDocumentCategory = 'policy' | 'letter' | 'contract' | 'identity' | 'payroll' | 'other';
export type HrDocumentScope = 'company' | 'personal' | 'all';

export type HrDocument = {
  id: number;
  userId: number | null;
  title: string;
  category: HrDocumentCategory;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  requestId: number | null;
  uploadedByName: string | null;
  createdAt: string;
  scope: 'company' | 'personal';
};

export type RequestDetail = {
  request: HrRequest;
  /** The first page of the timeline, oldest first. */
  comments: Page<HrRequestComment>;
  documents: HrDocument[];
  documentsTotal: number;
};

/**
 * A request of a type (`requestTypeId`, with its form's `answers`), or a profile update
 * (`category: 'profile_update'` with the changed details in `payload`). The subject is needed
 * only for a type without a form; otherwise the type's name stands in for it.
 */
export type CreateRequestBody = {
  requestTypeId?: number;
  category?: HrRequestCategory;
  subject?: string | null;
  details?: string | null;
  answers?: Record<string, string | number | boolean>;
  payload?: ProfileUpdatePayload;
  clientKey: string;
};

/** A five-minute link to one file, relative to the API root. */
export type FileLink = { path: string; expiresAt: string };

/* -------------------------------------------------------------------------- */
/* Payslips, notifications, home                                               */
/* -------------------------------------------------------------------------- */

export type PayslipSummary = {
  id: number;
  /** `YYYY-MM`. */
  period: string;
  periodStart: string;
  periodEnd: string;
  netPay: number;
  grossEarnings: number;
  totalDeductions: number;
  lopDays: number;
  paidDays: number;
  approvedAt: string | null;
};

export type HrNotification = {
  id: number;
  kind: string;
  title: string;
  body: string | null;
  entityType: string | null;
  entityId: number | null;
  readAt: string | null;
  createdAt: string;
};

export type NotificationPage = Page<HrNotification> & { unread: number };

/** `GET /hr/dashboard` — one snapshot for the whole home screen. */
export type Dashboard = {
  today: {
    date: string;
    day: AttendanceDay | null;
    assignment: Assignment;
    missingPunch: { workDate: string } | null;
  };
  leave: {
    year: number;
    pendingRequests: number;
    nextApproved: { id: number; startDate: string; endDate: string; typeName: string; kind: LeaveKind } | null;
  };
  requests: { open: number };
  notifications: { unread: number; latest: HrNotification[] };
  payslip: { latest: { id: number; period: string; netPay: number } | null };
  holidays: { upcoming: Holiday[] };
  team: { pendingApprovals: number; leave: number; regularisations: number } | null;
};

/** One person in a manager's team, with their day so far. */
export type TeamMember = {
  id: number;
  name: string;
  employeeCode: string;
  designationName: string | null;
  departmentName: string | null;
  today: {
    date: string;
    status: CalendarDayStatus;
    checkedInAt: string | null;
    checkedOutAt: string | null;
    currentlyIn: boolean;
    leave: { typeName: string; kind: LeaveKind; halfDay: HalfDay } | null;
  };
};

/* -------------------------------------------------------------------------- */
/* Approvals                                                                   */
/* -------------------------------------------------------------------------- */

/** The kinds built in; each of HR's request types with approval steps is `request:<type id>`. */
export type BuiltInWorkflowType = 'leave' | 'wfh' | 'field' | 'attendance_correction' | 'permission';
export type WorkflowType = BuiltInWorkflowType | `request:${number}`;
export type RecordType = 'leave_request' | 'regularisation' | 'permission_request' | 'hr_request';

/** The inbox filter: one built-in kind, or `request` — every request type together. */
export type InboxFilter = BuiltInWorkflowType | 'request';

/** One request waiting for the signed-in approver. */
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
  /** The employee's own reason for asking. */
  requestReason: string | null;
  /** The particulars worth deciding on: "Check-in asked for · 09:00", "Half day · First half". */
  details: Array<{ label: string; value: string }>;
  /** Theirs by name, a group they belong to, or as someone's stand-in. */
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

export type WorkflowStage = {
  stageNo: number;
  name: string;
  decision: 'any' | 'all';
  status: 'done' | 'current' | 'waiting' | 'skipped';
};

/** A request's approval steps: its stages, every task, and what happened. */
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
  stages: WorkflowStage[];
  tasks: WorkflowTaskView[];
  history: WorkflowHistoryEntry[];
  canAct: 'task' | 'override' | null;
};

/** `final`: decided. `stage`: on to the next stage. `waiting`: others in this stage still have to. */
export type DecisionOutcome = 'final' | 'stage' | 'waiting';

export type Delegation = {
  id: number;
  /** Relative to the signed-in account: they named this stand-in, or were named. */
  direction: 'given' | 'received';
  delegatorAccountId: number;
  delegatorName: string;
  delegateAccountId: number;
  delegateName: string;
  startsOn: string;
  endsOn: string;
  reason: string | null;
  status: 'upcoming' | 'active' | 'ended' | 'revoked';
  createdByName: string | null;
  revokedAt: string | null;
  revokedByName: string | null;
  createdAt: string;
};

export type DelegationInput = {
  delegateAccountId: number;
  startsOn: string;
  endsOn: string;
  reason?: string | null;
};

export type AccountChoice = { accountId: number; name: string; email: string; employeeCode: string | null };

/** The longest stand-in the server accepts, in days. */
export const MAX_STAND_IN_DAYS = 120;

/* -------------------------------------------------------------------------- */
/* Words                                                                       */
/* -------------------------------------------------------------------------- */

/** Leave, permission and corrections, as an employee reads them. */
export const DECISION_LABELS: Record<LeaveStatus, string> = {
  pending: 'Pending',
  approved: 'Approved',
  rejected: 'Declined',
  cancelled: 'Cancelled',
};

export const DECISION_TONE: Record<LeaveStatus, 'progress' | 'good' | 'bad' | 'neutral'> = {
  pending: 'progress',
  approved: 'good',
  rejected: 'bad',
  cancelled: 'neutral',
};

export const REQUEST_STATUS_LABELS: Record<HrRequestStatus, string> = {
  pending: 'Waiting for approval',
  open: 'Open',
  in_progress: 'In progress',
  approved: 'Approved',
  resolved: 'Resolved',
  rejected: 'Declined',
  cancelled: 'Cancelled',
};

export const REQUEST_STATUS_TONE: Record<HrRequestStatus, 'warn' | 'progress' | 'good' | 'bad' | 'neutral'> = {
  pending: 'warn',
  open: 'warn',
  in_progress: 'progress',
  approved: 'good',
  resolved: 'good',
  rejected: 'bad',
  cancelled: 'neutral',
};

/** Still waiting on somebody: the person can still reply, and cancel. */
export function isActiveRequest(status: HrRequestStatus): boolean {
  return status === 'pending' || status === 'open' || status === 'in_progress';
}

/** The old categories, with when to use each. Only "Update my details" is still offered by category. */
export const REQUEST_CATEGORY_META: Record<HrRequestCategory, { label: string; title: string; description: string }> = {
  profile_update: {
    label: 'Profile update',
    title: 'Update my details',
    description: 'Change your phone, address, emergency contact or date of birth.',
  },
  letter: { label: 'Letter', title: 'Ask for a letter', description: 'An employment, experience, salary or address letter.' },
  payroll: { label: 'Payroll', title: 'Pay and payslips', description: 'A question about your salary, deductions or a payslip.' },
  attendance: {
    label: 'Attendance',
    title: 'Attendance',
    description: 'Something about your attendance record that a correction does not cover.',
  },
  leave: { label: 'Leave', title: 'Leave', description: 'A question about your leave or a leave decision.' },
  it: { label: 'IT', title: 'IT and equipment', description: 'Your laptop, email, system access or other equipment.' },
  other: { label: 'Other', title: 'Something else', description: 'Anything else you need from HR.' },
};

export const PROFILE_FIELDS: readonly ProfileUpdateField[] = [
  'phone',
  'address',
  'emergencyContactName',
  'emergencyContactPhone',
  'dateOfBirth',
];

export const PROFILE_FIELD_LABELS: Record<ProfileUpdateField, string> = {
  phone: 'Phone',
  address: 'Address',
  emergencyContactName: 'Emergency contact name',
  emergencyContactPhone: 'Emergency contact phone',
  dateOfBirth: 'Date of birth',
};

export const DOCUMENT_CATEGORY_LABELS: Record<HrDocumentCategory, string> = {
  policy: 'Policy',
  letter: 'Letter',
  contract: 'Contract',
  identity: 'Identity',
  payroll: 'Payroll',
  other: 'Other',
};

/** The built-in kinds' names. A task or workflow names its own kind in `typeLabel`: use that. */
export const WORKFLOW_TYPE_LABELS: Record<BuiltInWorkflowType, string> = {
  leave: 'Leave',
  wfh: 'Work from home',
  field: 'Field work',
  attendance_correction: 'Attendance correction',
  permission: 'Permission',
};

export const WORKFLOW_TYPES: readonly BuiltInWorkflowType[] = ['leave', 'wfh', 'field', 'attendance_correction', 'permission'];

export const DELEGATION_STATUS_LABELS: Record<Delegation['status'], string> = {
  upcoming: 'Starts later',
  active: 'Now',
  ended: 'Ended',
  revoked: 'Ended early',
};

/* -------------------------------------------------------------------------- */
/* The calls                                                                   */
/* -------------------------------------------------------------------------- */

const HR = '/hr';

export const selfServiceApi = {
  me: (signal?: AbortSignal) =>
    adminRequest<{ employee: MyProfile }>(`${HR}/auth/me`, { signal }).then((result) => result.employee),

  dashboard: (signal?: AbortSignal) => adminRequest<Dashboard>(`${HR}/dashboard`, { signal }),

  attendance: {
    today: (signal?: AbortSignal) => adminRequest<TodayResult>(`${HR}/attendance/today`, { signal }),

    /** One month, every date classified by the server. At most 31 entries. */
    calendar: (month: string | undefined, signal?: AbortSignal) =>
      adminRequest<{ month: string; days: CalendarDay[] }>(`${HR}/attendance/calendar${query({ month })}`, { signal }),

    corrections: (params: { page: number; pageSize: number }, signal?: AbortSignal) =>
      adminRequest<Page<Regularisation>>(`${HR}/attendance/regularisations${query(params)}`, { signal }),

    raiseCorrection: (body: RegularisationInput) =>
      adminRequest<{ request: Regularisation }>(`${HR}/attendance/regularisations`, { method: 'POST', body }).then(
        (result) => result.request,
      ),
  },

  leave: {
    types: (signal?: AbortSignal) =>
      adminRequest<{ items: LeaveType[] }>(`${HR}/leave/types`, { signal }).then((result) => result.items),

    preview: (draft: LeaveDraft, signal?: AbortSignal) =>
      adminRequest<LeavePreview>(`${HR}/leave/preview${query({ ...draft })}`, { signal }),

    compOffDays: (signal?: AbortSignal) =>
      adminRequest<{ validityDays: number; items: CompOffDay[] }>(`${HR}/leave/comp-off/days`, { signal }),

    requests: (params: { status?: LeaveStatus | 'all'; page: number; pageSize: number }, signal?: AbortSignal) =>
      adminRequest<Page<LeaveRequest>>(`${HR}/leave/requests${query(params)}`, { signal }),

    request: (id: number, signal?: AbortSignal) =>
      adminRequest<{ request: LeaveRequest }>(`${HR}/leave/requests/${id}`, { signal }).then((result) => result.request),

    /** 201 for a new request; 200 with `deduplicated` for a retry the server already has. */
    apply: (body: LeaveApplyBody) =>
      adminRequest<{ request: LeaveRequest; deduplicated: boolean }>(`${HR}/leave/requests`, { method: 'POST', body }),

    cancel: (id: number) =>
      adminRequest<{ request: LeaveRequest }>(`${HR}/leave/requests/${id}/cancel`, { method: 'POST' }).then(
        (result) => result.request,
      ),

    holidays: (year: number | undefined, signal?: AbortSignal) =>
      adminRequest<{ year: number; items: Holiday[] }>(`${HR}/leave/holidays${query({ year })}`, { signal }),
  },

  permissions: {
    policy: (signal?: AbortSignal) => adminRequest<PermissionPolicy>(`${HR}/permissions/policy`, { signal }),

    preview: (draft: PermissionDraft, signal?: AbortSignal) =>
      adminRequest<PermissionPreview>(`${HR}/permissions/preview${query(draft)}`, { signal }),

    requests: (params: { status?: PermissionStatus | 'all'; page: number; pageSize: number }, signal?: AbortSignal) =>
      adminRequest<Page<PermissionRequest>>(`${HR}/permissions/requests${query(params)}`, { signal }),

    request: (id: number, signal?: AbortSignal) =>
      adminRequest<{ request: PermissionRequest }>(`${HR}/permissions/requests/${id}`, { signal }).then(
        (result) => result.request,
      ),

    apply: (body: PermissionDraft & { reason: string; clientKey: string }) =>
      adminRequest<{ request: PermissionRequest; deduplicated: boolean }>(`${HR}/permissions/requests`, {
        method: 'POST',
        body,
      }),

    cancel: (id: number) =>
      adminRequest<{ request: PermissionRequest }>(`${HR}/permissions/requests/${id}/cancel`, { method: 'POST' }).then(
        (result) => result.request,
      ),
  },

  requests: {
    /** What can be asked for, built-in first, each with its form. A short list. */
    types: (signal?: AbortSignal) =>
      adminRequest<{ items: RequestTypeOption[] }>(`${HR}/requests/types`, { signal }).then((result) => result.items),

    list: (params: { status?: HrRequestStatusFilter; page: number; pageSize: number }, signal?: AbortSignal) =>
      adminRequest<Page<HrRequest>>(`${HR}/requests${query(params)}`, { signal }),

    detail: (id: number, signal?: AbortSignal) => adminRequest<RequestDetail>(`${HR}/requests/${id}`, { signal }),

    comments: (id: number, params: { page: number; pageSize: number }, signal?: AbortSignal) =>
      adminRequest<Page<HrRequestComment>>(`${HR}/requests/${id}/comments${query(params)}`, { signal }),

    create: (body: CreateRequestBody) =>
      adminRequest<{ request: HrRequest; deduplicated: boolean }>(`${HR}/requests`, { method: 'POST', body }),

    /** No client key: the server answers the same comment sent again within minutes with the first. */
    comment: (id: number, body: string) =>
      adminRequest<{ comment: HrRequestComment; request: HrRequest; deduplicated: boolean }>(
        `${HR}/requests/${id}/comments`,
        { method: 'POST', body: { body } },
      ),

    cancel: (id: number) =>
      adminRequest<{ request: HrRequest }>(`${HR}/requests/${id}/cancel`, { method: 'POST' }).then(
        (result) => result.request,
      ),
  },

  documents: {
    list: (params: { scope?: HrDocumentScope; requestId?: number; page: number; pageSize: number }, signal?: AbortSignal) =>
      adminRequest<Page<HrDocument>>(`${HR}/documents${query(params)}`, { signal }),

    link: (id: number) => adminRequest<FileLink>(`${HR}/documents/${id}/link`, { method: 'POST' }),
  },

  payslips: {
    list: (params: { year?: number; page: number; pageSize: number }, signal?: AbortSignal) =>
      adminRequest<Page<PayslipSummary>>(`${HR}/payslips${query(params)}`, { signal }),

    /** A fresh download link on every click: it is good for a few minutes only. */
    link: (id: number) => adminRequest<FileLink>(`${HR}/payslips/${id}/link`, { method: 'POST' }),
  },

  notifications: {
    list: (params: { page: number; pageSize: number; unreadOnly?: boolean }, signal?: AbortSignal) =>
      adminRequest<NotificationPage>(
        `${HR}/notifications${query({ ...params, unreadOnly: params.unreadOnly ? 'true' : undefined })}`,
        { signal },
      ),

    markRead: (ids: number[]) =>
      adminRequest<{ changed: number; unread: number }>(`${HR}/notifications/read`, { method: 'POST', body: { ids } }),

    markAllRead: () =>
      adminRequest<{ changed: number; unread: number }>(`${HR}/notifications/read-all`, { method: 'POST' }),
  },

  /** A manager's team — `hrm.team.manage` only. */
  team: {
    members: (params: { q?: string; page: number; pageSize: number }, signal?: AbortSignal) =>
      adminRequest<Page<TeamMember>>(`${HR}/team/members${query(params)}`, { signal }),
  },
};

export const approvalsApi = {
  inbox: (params: { page: number; pageSize: number; workflowType?: InboxFilter }, signal?: AbortSignal) =>
    adminRequest<Page<InboxTask>>(`/approvals/inbox${query(params)}`, { signal }),

  count: (signal?: AbortSignal) =>
    adminRequest<{ pending: number }>('/approvals/inbox/count', { signal }).then((result) => result.pending),

  decide: (taskId: number, decision: 'approve' | 'reject', note: string | null) =>
    adminRequest<{ outcome: DecisionOutcome; workflow: WorkflowView | null }>(`/approvals/tasks/${taskId}/${decision}`, {
      method: 'POST',
      body: { note: note && note.trim() ? note.trim() : null },
    }),

  /** A request's approval steps, for its owner, its approvers and HR. Null when it has none. */
  record: (recordType: RecordType, recordId: number, signal?: AbortSignal) =>
    adminRequest<{ workflow: WorkflowView | null }>(`/approvals/records/${recordType}/${recordId}`, { signal }).then(
      (result) => result.workflow,
    ),

  delegations: (params: { page: number; pageSize: number }, signal?: AbortSignal) =>
    adminRequest<Page<Delegation>>(`/approvals/delegations${query(params)}`, { signal }),

  createDelegation: (body: DelegationInput) =>
    adminRequest<{ delegation: Delegation }>('/approvals/delegations', { method: 'POST', body }).then(
      (result) => result.delegation,
    ),

  revokeDelegation: (id: number) =>
    adminRequest<{ delegation: Delegation }>(`/approvals/delegations/${id}/revoke`, { method: 'POST' }).then(
      (result) => result.delegation,
    ),

  people: (params: { q?: string; page: number; pageSize: number }, signal?: AbortSignal) =>
    adminRequest<Page<AccountChoice>>(`/approvals/people${query(params)}`, { signal }),
};
