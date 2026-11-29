import { adminRequest, apiBaseUrl } from './api';
import type { HrPaginated } from './hr';
import { hrQuery } from './hrLeave';

/**
 * The HR requests, shared documents and announcements admin API
 * (`/api/admin/hr/requests`, `/documents`, `/notifications/broadcast`).
 *
 * Mirrored by hand from `backend/src/modules/hr/requests/requests.schema.ts`. Every call
 * goes through `adminRequest`, which carries the cookie session and puts the CSRF header
 * on every write — the multipart upload included: FormData is passed through untouched,
 * so the browser sets the multipart boundary itself.
 */

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                  */
/* -------------------------------------------------------------------------- */

export const HR_REQUEST_CATEGORIES = [
  'profile_update',
  'letter',
  'payroll',
  'attendance',
  'leave',
  'it',
  'other',
] as const;
export type HrRequestCategory = (typeof HR_REQUEST_CATEGORIES)[number];

export const HR_REQUEST_CATEGORY_LABELS: Record<HrRequestCategory, string> = {
  profile_update: 'Profile update',
  letter: 'Letter',
  payroll: 'Payroll',
  attendance: 'Attendance',
  leave: 'Leave',
  it: 'IT',
  other: 'Other',
};

/**
 * `pending`  — waiting for its approval steps (a request type that has them)
 * `open`     — with HR, nobody has picked it up yet
 * `approved` — approved, and nothing more is needed (a type whose approval completes it)
 */
export const HR_REQUEST_STATUSES = [
  'pending',
  'open',
  'in_progress',
  'approved',
  'resolved',
  'rejected',
  'cancelled',
] as const;
export type HrRequestStatus = (typeof HR_REQUEST_STATUSES)[number];

export const HR_REQUEST_STATUS_LABELS: Record<HrRequestStatus, string> = {
  pending: 'Waiting for approval',
  open: 'Open',
  in_progress: 'In progress',
  approved: 'Approved',
  resolved: 'Resolved',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};

export const HR_REQUEST_STATUS_TONE: Record<
  HrRequestStatus,
  'warn' | 'progress' | 'good' | 'bad' | 'neutral'
> = {
  pending: 'warn',
  open: 'warn',
  in_progress: 'progress',
  approved: 'good',
  resolved: 'good',
  rejected: 'bad',
  cancelled: 'neutral',
};

/** The list filter: each status, plus `active` (pending, open, in progress) and `closed`. */
export type HrRequestStatusFilter = HrRequestStatus | 'active' | 'closed' | 'all';

/** Still waiting on somebody — the employee and HR may still write on it. */
export function isActiveRequest(status: HrRequestStatus): boolean {
  return status === 'pending' || status === 'open' || status === 'in_progress';
}

/* ---- request types: the kinds of request, built-in and HR's own ---- */

export const FORM_FIELD_KINDS = ['text', 'long_text', 'number', 'date', 'yes_no', 'choice'] as const;
export type FormFieldKind = (typeof FORM_FIELD_KINDS)[number];

export const FORM_FIELD_KIND_LABELS: Record<FormFieldKind, string> = {
  text: 'Short text',
  long_text: 'Long text',
  number: 'Number',
  date: 'Date',
  yes_no: 'Yes/no',
  choice: 'Choice',
};

/** One question on a request type's form. `key` is the server's; answers are stored by it. */
export type FormField = {
  key: string;
  label: string;
  kind: FormFieldKind;
  required: boolean;
  /** For `choice`: the options, in order. Empty otherwise. */
  options: string[];
  hint: string | null;
};

/** A form field as sent: a new one has no `key` yet, an existing one keeps its own. */
export type FormFieldInput = Omit<FormField, 'key'> & { key?: string };

/** The server's limits, said up front in the form builder. */
export const REQUEST_TYPE_LIMITS = {
  name: 120,
  description: 300,
  fields: 15,
  label: 80,
  hint: 160,
  options: 20,
  option: 80,
} as const;

export type RequestType = {
  id: number;
  code: string;
  name: string;
  description: string | null;
  category: HrRequestCategory;
  /** One of the built-in kinds: it can be renamed or switched off, never deleted. */
  isSystem: boolean;
  /** False for "Profile update", which stays as it is. */
  isEditable: boolean;
  fields: FormField[];
  needsApproval: boolean;
  /** Approved: HR then handles it (`hr`), or that completes it (`done`). */
  afterApproval: 'hr' | 'done';
  isActive: boolean;
  sortOrder: number;
  /** Its workflows' kind on HR → Workflows. */
  workflowType: `request:${number}`;
  createdByName: string | null;
  updatedByName: string | null;
  updatedAt: string;
  requestCount: number;
};

export type RequestTypeInput = {
  name: string;
  description: string | null;
  fields: FormFieldInput[];
  needsApproval: boolean;
  afterApproval: 'hr' | 'done';
  isActive: boolean;
};

/** One answer of a request's form, as asked. `text` is ready to show: "25,000", "Yes", "3 Dec 2026", "—". */
export type HrRequestAnswer = {
  key: string;
  label: string;
  kind: FormFieldKind;
  value: string | number | boolean | null;
  text: string;
};

/** Answers as the server takes them, by field key. */
export type AnswersInput = Record<string, string | number | boolean>;

/** "Amount (number, required) · Reason (choice)". */
export function describeForm(fields: FormField[]): string {
  return fields
    .map((field) => `${field.label} (${FORM_FIELD_KIND_LABELS[field.kind].toLowerCase()}${field.required ? ', required' : ''})`)
    .join(' · ');
}

/**
 * The profile fields an employee may ask HR to change, in the order the diff lists
 * them. The server holds the same fixed list; nothing outside it can be requested.
 */
export const PROFILE_UPDATE_FIELDS = [
  'phone',
  'address',
  'emergencyContactName',
  'emergencyContactPhone',
  'dateOfBirth',
] as const;
export type ProfileUpdateField = (typeof PROFILE_UPDATE_FIELDS)[number];

export const PROFILE_UPDATE_LABELS: Record<ProfileUpdateField, string> = {
  phone: 'Phone',
  address: 'Address',
  emergencyContactName: 'Emergency contact name',
  emergencyContactPhone: 'Emergency contact phone',
  dateOfBirth: 'Date of birth',
};

/** The NEW values asked for. A key that is present changes; `null` clears the field. */
export type ProfileUpdatePayload = Partial<Record<ProfileUpdateField, string | null>>;

export const HR_DOCUMENT_CATEGORIES = ['policy', 'letter', 'contract', 'identity', 'payroll', 'other'] as const;
export type HrDocumentCategory = (typeof HR_DOCUMENT_CATEGORIES)[number];

export const HR_DOCUMENT_CATEGORY_LABELS: Record<HrDocumentCategory, string> = {
  policy: 'Policy',
  letter: 'Letter',
  contract: 'Contract',
  identity: 'Identity',
  payroll: 'Payroll',
  other: 'Other',
};

export type HrDocumentScope = 'company' | 'personal' | 'all';

/**
 * What the upload accepts, said before the round trip.
 *
 * The size is the server's default `MAX_UPLOAD_MB`, the same budget as a résumé. The
 * server is the authority — it checks the type, the bytes and the size again, and its
 * `errors.file` is shown under the file field whatever this says.
 */
export const HR_DOCUMENT_UPLOAD = {
  maxSizeBytes: 5 * 1024 * 1024,
  maxSizeLabel: '5 MB',
  extensions: ['.pdf', '.png', '.jpg', '.jpeg'],
  accept: '.pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg',
} as const;

/* -------------------------------------------------------------------------- */
/* Records                                                                     */
/* -------------------------------------------------------------------------- */

export type HrRequest = {
  id: number;
  userId: number;
  employeeName: string;
  employeeCode: string;
  category: HrRequestCategory;
  /** Its request type, and the type's name — what the request is ("Salary advance", "Letter"). */
  requestTypeId: number | null;
  typeName: string;
  subject: string;
  details: string | null;
  /** The type's form as answered; [] for a type without one. */
  answers: HrRequestAnswer[];
  /** It went through approval steps: its progress can be shown. */
  hasApproval: boolean;
  /** Only for `profile_update`; null for every other category. */
  payload: ProfileUpdatePayload | null;
  status: HrRequestStatus;
  resolvedByName: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  lastActivityAt: string;
  /** 'on_behalf' when HR raised it for the employee, with who did. */
  createdVia: 'self' | 'on_behalf';
  createdByName: string | null;
  createdAt: string;
  /** Timeline entries somebody wrote — comments, and status changes that carried a note. */
  commentCount: number;
  canCancel: boolean;
};

export type HrRequestComment = {
  id: number;
  authorType: 'employee' | 'admin' | 'system';
  authorName: string | null;
  body: string | null;
  /** Set when this entry records a status change. */
  statusFrom: HrRequestStatus | null;
  statusTo: HrRequestStatus | null;
  createdAt: string;
};

export type HrDocument = {
  id: number;
  /** Null for a company-wide document every employee can read. */
  userId: number | null;
  employeeName: string | null;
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

export type HrRequestDetail = {
  request: HrRequest;
  /** The first page of the timeline, oldest first. */
  comments: HrPaginated<HrRequestComment>;
  documents: HrDocument[];
  documentsTotal: number;
  /** For a profile update: the employee's present value of each requested field. */
  current: ProfileUpdatePayload | null;
};

export type HrDepartment = {
  id: number;
  name: string;
  code: string | null;
  isActive: boolean;
  employeeCount: number;
};

/* -------------------------------------------------------------------------- */
/* API                                                                         */
/* -------------------------------------------------------------------------- */

const BASE = '/admin/hr';

export type HrRequestQuery = {
  status?: HrRequestStatusFilter;
  category?: HrRequestCategory | 'all';
  requestTypeId?: number;
  userId?: number;
  q?: string;
  page?: number;
  pageSize?: number;
};

export type HrDocumentQuery = {
  scope?: HrDocumentScope;
  userId?: number;
  requestId?: number;
  q?: string;
  page?: number;
  pageSize?: number;
};

/**
 * The multipart body for an upload.
 *
 * Built here, next to the call, so the field names the server reads live in one place —
 * a misspelled multipart field is dropped without a word. The text fields go before the
 * file: the server reads the parts in order. `userId` is left out for a company-wide
 * document rather than sent empty.
 */
export function hrDocumentFormData(
  file: File,
  fields: {
    title: string;
    category: HrDocumentCategory;
    userId?: number | null;
    requestId?: number | null;
  },
): FormData {
  const form = new FormData();
  form.append('title', fields.title);
  form.append('category', fields.category);
  if (fields.userId) form.append('userId', String(fields.userId));
  if (fields.requestId) form.append('requestId', String(fields.requestId));
  form.append('file', file, file.name);
  return form;
}

export const hrRequestsApi = {
  /* ---- request types ---- */

  /** Every request type, built-in first, with its form and how many requests it has. A short list. */
  listTypes: (signal?: AbortSignal) =>
    adminRequest<{ items: RequestType[] }>(`${BASE}/request-types`, { signal }).then((r) => r.items),

  /** With approval steps, its first workflow (the reporting manager; HR when there is none) is made too. */
  createType: (body: RequestTypeInput) =>
    adminRequest<{ requestType: RequestType }>(`${BASE}/request-types`, { method: 'POST', body }).then(
      (r) => r.requestType,
    ),

  /** Replaces the name, form and approval settings. 409 for "Profile update". */
  updateType: (id: number, body: RequestTypeInput) =>
    adminRequest<{ requestType: RequestType }>(`${BASE}/request-types/${id}`, { method: 'PUT', body }).then(
      (r) => r.requestType,
    ),

  /** Only one of HR's own, never used. 409 `request_type_system` / `request_type_used` otherwise. */
  removeType: (id: number) =>
    adminRequest<{ success: true }>(`${BASE}/request-types/${id}`, { method: 'DELETE' }),

  /* ---- requests ---- */

  /** The queue: open first, then in progress, oldest first within each. */
  listRequests: (query: HrRequestQuery, signal?: AbortSignal) =>
    adminRequest<HrPaginated<HrRequest>>(`${BASE}/requests${hrQuery(query)}`, { signal }),

  /** For the badge: new requests nobody has picked up, and those being worked on. */
  counts: (signal?: AbortSignal) =>
    adminRequest<{ open: number; inProgress: number }>(`${BASE}/requests/count`, { signal }),

  getRequest: (id: number, signal?: AbortSignal) =>
    adminRequest<HrRequestDetail>(`${BASE}/requests/${id}`, { signal }),

  /** One page of the timeline, oldest first. */
  comments: (id: number, query: { page: number; pageSize: number }, signal?: AbortSignal) =>
    adminRequest<HrPaginated<HrRequestComment>>(`${BASE}/requests/${id}/comments${hrQuery(query)}`, {
      signal,
    }),

  /**
   * Moves a request. A rejection needs a note. Resolving a profile update APPLIES it to
   * the employee's record; `applied` says what changed.
   */
  changeStatus: (id: number, status: 'in_progress' | 'resolved' | 'rejected', note?: string) =>
    adminRequest<{
      request: HrRequest;
      applied: { before: ProfileUpdatePayload; after: ProfileUpdatePayload } | null;
    }>(`${BASE}/requests/${id}/status`, {
      method: 'POST',
      body: note && note.trim() ? { status, note: note.trim() } : { status },
    }),

  /**
   * Raises a request for an employee: it is theirs, shows in their app, and records who raised
   * it. A type with approval steps starts waiting for them. The subject is needed only for a
   * type without a form; field errors come back as `answers.<key>`.
   */
  createForEmployee: (body: {
    userId: number;
    requestTypeId: number;
    subject: string | null;
    details: string | null;
    answers: AnswersInput;
    clientKey: string;
  }) =>
    adminRequest<{ request: HrRequest; deduplicated: boolean }>(`${BASE}/requests`, { method: 'POST', body }),

  addComment: (id: number, body: string) =>
    adminRequest<{ comment: HrRequestComment; request: HrRequest; deduplicated: boolean }>(
      `${BASE}/requests/${id}/comments`,
      { method: 'POST', body: { body } },
    ),

  /* ---- documents ---- */

  listDocuments: (query: HrDocumentQuery, signal?: AbortSignal) =>
    adminRequest<HrPaginated<HrDocument>>(`${BASE}/documents${hrQuery(query)}`, { signal }),

  /** Build the body with `hrDocumentFormData`. `recipients` is how many were notified. */
  uploadDocument: (form: FormData, signal?: AbortSignal) =>
    adminRequest<{ document: HrDocument; recipients: number }>(`${BASE}/documents`, {
      method: 'POST',
      body: form,
      signal,
    }),

  /**
   * A plain link, not a fetch. The download is a same-site GET, so the admin's session
   * cookie travels with it, and the browser streams the file (or follows the storage
   * redirect) without the page holding the bytes.
   */
  documentDownloadUrl: (id: number) => `${apiBaseUrl()}${BASE}/documents/${id}/download`,

  /** A soft delete: hidden everywhere and never served again. */
  removeDocument: (id: number) =>
    adminRequest<{ document: HrDocument }>(`${BASE}/documents/${id}`, { method: 'DELETE' }).then(
      (r) => r.document,
    ),

  /* ---- announcements ---- */

  broadcast: (body: { title: string; body?: string; departmentId?: number }) =>
    adminRequest<{ recipients: number }>(`${BASE}/notifications/broadcast`, {
      method: 'POST',
      body,
    }).then((r) => r.recipients),

  /** Departments, for the announcement audience. A bounded list. */
  listDepartments: (signal?: AbortSignal) =>
    adminRequest<{ items: HrDepartment[] }>(`${BASE}/departments`, { signal }).then((r) => r.items),
};

/* -------------------------------------------------------------------------- */
/* Formatting                                                                  */
/* -------------------------------------------------------------------------- */

/** Bytes as KB or MB, the way the file field shows them. */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb < 1024 ? `${Math.max(1, Math.round(kb))} KB` : `${(kb / 1024).toFixed(1)} MB`;
}

/** "PDF", "PNG", "JPEG" from the stored MIME type. */
export function documentTypeLabel(mimeType: string): string {
  if (mimeType === 'application/pdf') return 'PDF';
  if (mimeType === 'image/png') return 'PNG';
  if (mimeType === 'image/jpeg') return 'JPEG';
  return mimeType;
}

/**
 * Feedback before an upload, so a wrong file is caught without a round trip. The server
 * checks all of this again — and the bytes themselves — and its answer decides.
 */
export function checkHrDocumentFile(file: File): string | null {
  const name = file.name.toLowerCase();
  if (!HR_DOCUMENT_UPLOAD.extensions.some((extension) => name.endsWith(extension))) {
    return 'Choose a PDF, PNG or JPEG file.';
  }
  if (file.size === 0) return 'This file is empty.';
  if (file.size > HR_DOCUMENT_UPLOAD.maxSizeBytes) {
    return `This file is ${formatFileSize(file.size)}. The limit is ${HR_DOCUMENT_UPLOAD.maxSizeLabel}.`;
  }
  return null;
}

/** A title from a file name: "Offer letter - Priya.pdf" → "Offer letter - Priya". */
export function titleFromFileName(name: string): string {
  return name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}
