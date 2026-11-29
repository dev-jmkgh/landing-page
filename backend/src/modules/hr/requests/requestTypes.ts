import { z } from 'zod';
import { execute, query, queryOne, withTransaction, type ResultSetHeader, type RowDataPacket } from '../../../db/pool';
import { badRequest, conflict, notFound } from '../../../utils/httpError';
import { HR_REQUEST_CATEGORIES, type HrRequestCategory } from './requests.schema';

/**
 * Request types (migration 046): the kinds of HR request, built-in and HR's own.
 *
 * A type is a name, an optional short form, and optionally APPROVAL STEPS. With steps, a
 * request starts `pending` and goes through the approval workflow for `request:<type id>`
 * — built on HR → Workflows like leave's — then, approved, either lands in HR's queue
 * (`after_approval = 'hr'`) or is done (`'done'`). Without, it goes straight to HR, as
 * every request did before.
 *
 * The built-in types are the old categories. They can be renamed, given a form or steps,
 * or switched off, but not deleted; "Profile update" is the exception and stays as it is,
 * because resolving one writes the employee's record.
 */

/* -------------------------------------------------------------------------- */
/* The form                                                                    */
/* -------------------------------------------------------------------------- */

export const FIELD_KINDS = ['text', 'long_text', 'number', 'date', 'yes_no', 'choice'] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

export type FormField = {
  /** Stable across edits: answers are stored by it. */
  key: string;
  label: string;
  kind: FieldKind;
  required: boolean;
  /** For `choice`: the options, in order. Empty otherwise. */
  options: string[];
  hint: string | null;
};

/** One answer, as it was asked: the label is kept so a later edit of the form never changes it. */
export type Answer = {
  key: string;
  label: string;
  kind: FieldKind;
  value: string | number | boolean | null;
};

const MAX_FIELDS = 15;
const KEY_PATTERN = /^[a-z][a-z0-9_]{0,33}$/;
/** Kinds a workflow condition can test: `form.<key>`. */
export const TESTABLE_KINDS: readonly FieldKind[] = ['number', 'choice', 'yes_no'];

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Keep it to ${max} characters or fewer.`)
    .nullish()
    .transform((value) => (value ? value : null));

const fieldSchema = z.object({
  key: z.string().trim().regex(KEY_PATTERN).optional(),
  label: z
    .string({ required_error: 'Name the field.' })
    .transform((value) => value.replace(/\s+/g, ' ').trim())
    .pipe(z.string().min(2, 'Name the field.').max(80, 'Keep the field name to 80 characters or fewer.')),
  kind: z.enum(FIELD_KINDS, { errorMap: () => ({ message: 'Choose what kind of answer it takes.' }) }),
  required: z.boolean().default(false),
  options: z.array(z.string().trim().min(1).max(80, 'Keep each option to 80 characters or fewer.')).max(20, 'At most 20 options.').default([]),
  hint: optionalText(160),
});

export const requestTypeSchema = z
  .object({
    name: z
      .string({ required_error: 'Name the request type.' })
      .transform((value) => value.replace(/\s+/g, ' ').trim())
      .pipe(z.string().min(2, 'Name the request type.').max(120, 'Keep the name to 120 characters or fewer.')),
    description: optionalText(300),
    fields: z.array(fieldSchema).max(MAX_FIELDS, `At most ${MAX_FIELDS} fields.`).default([]),
    needsApproval: z.boolean().default(false),
    afterApproval: z.enum(['hr', 'done']).default('hr'),
    isActive: z.boolean().default(true),
  })
  .superRefine((value, context) => {
    const labels = new Set<string>();
    value.fields.forEach((field, index) => {
      const label = field.label.toLowerCase();
      if (labels.has(label)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['fields', index, 'label'], message: 'Two fields have this name.' });
      }
      labels.add(label);
      if (field.kind === 'choice' && new Set(field.options).size < 2) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['fields', index, 'options'], message: 'Give at least two different options.' });
      }
    });
  });
export type RequestTypeInput = z.infer<typeof requestTypeSchema>;

/* -------------------------------------------------------------------------- */
/* Records                                                                     */
/* -------------------------------------------------------------------------- */

export type RequestType = {
  id: number;
  code: string;
  name: string;
  description: string | null;
  category: HrRequestCategory;
  isSystem: boolean;
  /** Profile update: shown, never changed — resolving one writes the employee's record. */
  isEditable: boolean;
  fields: FormField[];
  needsApproval: boolean;
  afterApproval: 'hr' | 'done';
  isActive: boolean;
  sortOrder: number;
  /** Its workflows' type on HR → Workflows. */
  workflowType: `request:${number}`;
  createdByName: string | null;
  updatedByName: string | null;
  updatedAt: string;
};

interface TypeRow extends RowDataPacket {
  id: number;
  code: string;
  name: string;
  description: string | null;
  category: HrRequestCategory;
  is_system: number;
  fields: unknown;
  needs_approval: number;
  after_approval: 'hr' | 'done';
  is_active: number;
  sort_order: number;
  created_by_name: string | null;
  updated_by_name: string | null;
  updated_at: Date | string;
}

function parseJsonArray(value: unknown): unknown[] {
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? raw : [];
}

/** The stored form, narrowed to well-formed fields: a bad entry is dropped, not served. */
function parseFields(value: unknown): FormField[] {
  const fields: FormField[] = [];
  for (const entry of parseJsonArray(value)) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as Record<string, unknown>;
    const kind = raw.kind as FieldKind;
    if (typeof raw.key !== 'string' || typeof raw.label !== 'string' || !FIELD_KINDS.includes(kind)) continue;
    fields.push({
      key: raw.key,
      label: raw.label,
      kind,
      required: raw.required === true,
      options: Array.isArray(raw.options) ? raw.options.filter((option): option is string => typeof option === 'string') : [],
      hint: typeof raw.hint === 'string' ? raw.hint : null,
    });
  }
  return fields;
}

/** Stored answers, narrowed the same way. */
export function parseAnswers(value: unknown): Answer[] {
  const answers: Answer[] = [];
  for (const entry of parseJsonArray(value)) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as Record<string, unknown>;
    const kind = raw.kind as FieldKind;
    if (typeof raw.key !== 'string' || typeof raw.label !== 'string' || !FIELD_KINDS.includes(kind)) continue;
    const valueRaw = raw.value;
    const valueOk = valueRaw === null || ['string', 'number', 'boolean'].includes(typeof valueRaw);
    answers.push({ key: raw.key, label: raw.label, kind, value: valueOk ? (valueRaw as Answer['value']) : null });
  }
  return answers;
}

function toType(row: TypeRow): RequestType {
  const id = Number(row.id);
  return {
    id,
    code: row.code,
    name: row.name,
    description: row.description,
    category: HR_REQUEST_CATEGORIES.includes(row.category) ? row.category : 'other',
    isSystem: Number(row.is_system) === 1,
    isEditable: row.code !== 'profile_update',
    fields: parseFields(row.fields),
    needsApproval: Number(row.needs_approval) === 1,
    afterApproval: row.after_approval === 'done' ? 'done' : 'hr',
    isActive: Number(row.is_active) === 1,
    sortOrder: Number(row.sort_order),
    workflowType: `request:${id}`,
    createdByName: row.created_by_name,
    updatedByName: row.updated_by_name,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/* -------------------------------------------------------------------------- */
/* Workflow types                                                              */
/* -------------------------------------------------------------------------- */

export const REQUEST_WORKFLOW_PATTERN = /^request:(\d{1,9})$/;

/** The request type behind a workflow type `request:<id>`, or null for a built-in kind. */
export function requestTypeIdOf(workflowType: string): number | null {
  const match = REQUEST_WORKFLOW_PATTERN.exec(workflowType);
  return match ? Number(match[1]) : null;
}

/** Who decides a request type's steps when nobody named can: HR. */
export const REQUEST_APPROVE_PERMISSION = 'hrm.requests.approve';

/* -------------------------------------------------------------------------- */
/* Reading                                                                     */
/* -------------------------------------------------------------------------- */

const TYPE_SELECT = 'SELECT * FROM hr_request_types';

/** Every type: built-in first in their order, then HR's own by name. A short list. */
export async function listRequestTypes(options: { activeOnly?: boolean } = {}): Promise<RequestType[]> {
  const rows = await query<TypeRow>(
    `${TYPE_SELECT} ${options.activeOnly ? 'WHERE is_active = 1' : ''}
      ORDER BY is_system DESC, sort_order ASC, name ASC LIMIT 200`,
  );
  return rows.map(toType);
}

/** How many requests each type has, for the admin list (a type with requests cannot be deleted). */
export async function requestCounts(): Promise<Map<number, number>> {
  const rows = await query<RowDataPacket & { request_type_id: number; total: number }>(
    'SELECT request_type_id, COUNT(*) AS total FROM hr_requests WHERE request_type_id IS NOT NULL GROUP BY request_type_id',
  );
  return new Map(rows.map((row) => [Number(row.request_type_id), Number(row.total)]));
}

export async function findRequestType(id: number): Promise<RequestType | null> {
  const row = await queryOne<TypeRow>(`${TYPE_SELECT} WHERE id = ? LIMIT 1`, [id]);
  return row ? toType(row) : null;
}

/** The built-in type of an old category — what a request raised the old way becomes. */
export async function systemTypeFor(category: HrRequestCategory): Promise<RequestType | null> {
  const row = await queryOne<TypeRow>(`${TYPE_SELECT} WHERE is_system = 1 AND code = ? LIMIT 1`, [category]);
  return row ? toType(row) : null;
}

/** A workflow type's name for people: "Leave" is the schema's; a request type's is its own. */
export async function requestWorkflowLabel(workflowType: string): Promise<string | null> {
  const id = requestTypeIdOf(workflowType);
  if (id === null) return null;
  return (await findRequestType(id))?.name ?? 'A removed request type';
}

/* -------------------------------------------------------------------------- */
/* Writing                                                                     */
/* -------------------------------------------------------------------------- */

function slug(text: string, max: number): string {
  const base = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, max);
  return /^[a-z]/.test(base) ? base : `f_${base}`.slice(0, max);
}

/**
 * The form to store: every field keeps its key when it already had one (answers are stored
 * by it), a new field gets one from its label, and options only on a choice.
 */
function settleFields(fields: RequestTypeInput['fields'], before: FormField[]): FormField[] {
  const known = new Set(before.map((field) => field.key));
  // First the keys that stay (an existing field, once); then new keys that clash with none.
  const kept = fields.map((field, index) =>
    field.key && known.has(field.key) && fields.findIndex((other) => other.key === field.key) === index ? field.key : null,
  );
  const used = new Set(kept.filter((key): key is string => key !== null));
  return fields.map((field, index) => {
    let key = kept[index];
    if (!key) {
      const base = slug(field.label, 30) || 'field';
      key = base;
      for (let n = 2; used.has(key); n += 1) key = `${base}_${n}`;
      used.add(key);
    }
    return {
      key,
      label: field.label,
      kind: field.kind,
      required: field.required,
      options: field.kind === 'choice' ? [...new Set(field.options)] : [],
      hint: field.hint,
    };
  });
}

/** Writes the request type's default workflow when it has approval steps and none yet. */
async function ensureTypeWorkflow(type: RequestType): Promise<void> {
  if (!type.needsApproval) return;
  // Lazy: the workflow definitions read request types to label and default them.
  const { ensureRequestTypeDefault } = await import('../workflow/workflow.definitions');
  await ensureRequestTypeDefault(type);
}

export async function createRequestType(input: RequestTypeInput, by: string): Promise<RequestType> {
  const fields = settleFields(input.fields, []);
  const id = await withTransaction(async (connection) => {
    const base = `custom_${slug(input.name, 40) || 'request'}`;
    let code = base;
    for (let n = 2; ; n += 1) {
      const [taken] = await connection.execute<RowDataPacket[]>('SELECT 1 FROM hr_request_types WHERE code = ?', [code]);
      if (taken.length === 0) break;
      code = `${base}_${n}`;
    }
    const [inserted] = await connection.execute<ResultSetHeader>(
      `INSERT INTO hr_request_types
         (code, name, description, category, is_system, fields, needs_approval, after_approval, is_active, sort_order,
          created_by_name, updated_by_name)
       VALUES (?, ?, ?, 'other', 0, ?, ?, ?, ?, 100, ?, ?)`,
      [
        code,
        input.name,
        input.description,
        JSON.stringify(fields),
        input.needsApproval ? 1 : 0,
        input.afterApproval,
        input.isActive ? 1 : 0,
        by.slice(0, 120),
        by.slice(0, 120),
      ],
    );
    return inserted.insertId;
  });
  const created = (await findRequestType(id))!;
  await ensureTypeWorkflow(created);
  return created;
}

export async function updateRequestType(id: number, input: RequestTypeInput, by: string): Promise<{ before: RequestType; after: RequestType }> {
  const before = await findRequestType(id);
  if (!before) throw notFound('Request type not found.');
  if (!before.isEditable) {
    throw conflict('Profile updates stay as they are: resolving one changes the employee’s record.', 'request_type_fixed');
  }
  const fields = settleFields(input.fields, before.fields);
  await execute(
    `UPDATE hr_request_types
        SET name = ?, description = ?, fields = ?, needs_approval = ?, after_approval = ?, is_active = ?, updated_by_name = ?
      WHERE id = ?`,
    [
      input.name,
      input.description,
      JSON.stringify(fields),
      input.needsApproval ? 1 : 0,
      input.afterApproval,
      input.isActive ? 1 : 0,
      by.slice(0, 120),
      id,
    ],
  );
  const after = (await findRequestType(id))!;
  await ensureTypeWorkflow(after);
  return { before, after };
}

/**
 * Deletes one of HR's own types that was never used, with its workflows. A built-in type,
 * or one with requests, is switched off instead: its requests still name it.
 */
export async function deleteRequestType(id: number): Promise<RequestType> {
  const current = await findRequestType(id);
  if (!current) throw notFound('Request type not found.');
  if (current.isSystem) throw conflict('A built-in request type cannot be deleted. Switch it off instead.', 'request_type_system');
  const used = await queryOne<RowDataPacket & { total: number }>(
    'SELECT COUNT(*) AS total FROM hr_requests WHERE request_type_id = ?',
    [id],
  );
  if (Number(used?.total ?? 0) > 0) {
    throw conflict('Requests of this type exist, so it cannot be deleted. Switch it off instead.', 'request_type_used');
  }
  await withTransaction(async (connection) => {
    await connection.execute('DELETE FROM wf_definitions WHERE workflow_type = ?', [current.workflowType]);
    await connection.execute('DELETE FROM hr_request_types WHERE id = ? AND is_system = 0', [id]);
  });
  return current;
}

/* -------------------------------------------------------------------------- */
/* Answering the form                                                          */
/* -------------------------------------------------------------------------- */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Checks a request's answers against its type's form and returns them as stored: one per
 * field, in the form's order, with its label. Problems come back as field errors keyed
 * `answers.<key>`, so a form can put each message under its field.
 */
export function settleAnswers(type: RequestType, raw: unknown): Answer[] {
  const given = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const errors: Record<string, string> = {};
  const answers: Answer[] = [];

  for (const field of type.fields) {
    const input = given[field.key];
    const blank = input === undefined || input === null || (typeof input === 'string' && input.trim() === '');
    if (blank) {
      if (field.required) errors[`answers.${field.key}`] = `${field.label}: this is needed.`;
      else answers.push({ key: field.key, label: field.label, kind: field.kind, value: null });
      continue;
    }
    let value: Answer['value'] = null;
    switch (field.kind) {
      case 'text':
      case 'long_text': {
        const text = String(input).trim();
        const max = field.kind === 'text' ? 200 : 2000;
        if (text.length > max) errors[`answers.${field.key}`] = `${field.label}: keep it to ${max} characters or fewer.`;
        value = field.kind === 'text' ? text.replace(/\s+/g, ' ') : text;
        break;
      }
      case 'number': {
        const number = typeof input === 'number' ? input : Number(String(input).replace(/,/g, '').trim());
        if (!Number.isFinite(number)) errors[`answers.${field.key}`] = `${field.label}: enter a number.`;
        else if (Math.abs(number) > 1e12) errors[`answers.${field.key}`] = `${field.label}: that number is too large.`;
        value = Number.isFinite(number) ? Math.round(number * 100) / 100 : null;
        break;
      }
      case 'date': {
        const text = String(input).trim();
        if (!DATE_PATTERN.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) {
          errors[`answers.${field.key}`] = `${field.label}: choose a date.`;
        }
        value = text;
        break;
      }
      case 'yes_no': {
        if (typeof input === 'boolean') value = input;
        else if (input === 'yes' || input === 'true') value = true;
        else if (input === 'no' || input === 'false') value = false;
        else errors[`answers.${field.key}`] = `${field.label}: answer yes or no.`;
        break;
      }
      case 'choice': {
        const text = String(input).trim();
        if (!field.options.includes(text)) errors[`answers.${field.key}`] = `${field.label}: choose one of the options.`;
        value = text;
        break;
      }
    }
    answers.push({ key: field.key, label: field.label, kind: field.kind, value });
  }

  if (Object.keys(errors).length > 0) {
    throw badRequest(Object.values(errors)[0]!, errors);
  }
  return answers;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** An answer for people: "Yes", "3 Dec 2026", "25,000". */
export function answerText(answer: Answer): string {
  if (answer.value === null) return '—';
  switch (answer.kind) {
    case 'yes_no':
      return answer.value ? 'Yes' : 'No';
    case 'number':
      return typeof answer.value === 'number' ? answer.value.toLocaleString('en-IN') : String(answer.value);
    case 'date': {
      const match = DATE_PATTERN.test(String(answer.value)) ? String(answer.value).split('-') : null;
      return match ? `${Number(match[2])} ${MONTHS[Number(match[1]) - 1]} ${match[0]}` : String(answer.value);
    }
    default:
      return String(answer.value);
  }
}

/** The answers a workflow condition can test, as facts: `form.<key>`. */
export function formFacts(answers: Answer[]): Record<string, string | number | boolean | null> {
  const facts: Record<string, string | number | boolean | null> = {};
  for (const answer of answers) {
    if (TESTABLE_KINDS.includes(answer.kind)) facts[`form.${answer.key}`] = answer.value;
  }
  return facts;
}
