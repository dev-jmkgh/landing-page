'use client';

import { useId, useRef, useState } from 'react';
import { ButtonSpinner } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import {
  FORM_FIELD_KINDS,
  FORM_FIELD_KIND_LABELS,
  REQUEST_TYPE_LIMITS,
  hrRequestsApi,
  type FormField,
  type FormFieldInput,
  type FormFieldKind,
  type RequestType,
  type RequestTypeInput,
} from '@/lib/hrRequests';
import { HrDialog, writeFailure } from '../leave/shared';
import { newDraftKey } from './shared';

/**
 * Creates or edits one request type: its name and description, the short form an employee
 * fills in, whether it is approved first, and what happens once it is.
 *
 * Each field on the form keeps its key from one edit to the next — answers are stored by
 * it — so a field moved, renamed or given a new hint still lines up with the answers
 * already given. A new field has no key until the server gives it one from its label.
 */

type FieldDraft = {
  /** This screen's key for the row. */
  draftKey: string;
  /** The server's key, for a field it already has. */
  key?: string;
  label: string;
  kind: FormFieldKind;
  required: boolean;
  /** One option per line, for a choice. */
  optionsText: string;
  hint: string;
};

function fieldToDraft(field: FormField): FieldDraft {
  return {
    draftKey: newDraftKey(),
    key: field.key,
    label: field.label,
    kind: field.kind,
    required: field.required,
    optionsText: field.options.join('\n'),
    hint: field.hint ?? '',
  };
}

function newField(): FieldDraft {
  return { draftKey: newDraftKey(), label: '', kind: 'text', required: false, optionsText: '', hint: '' };
}

function optionsOf(text: string): string[] {
  return [...new Set(text.split('\n').map((line) => line.trim()).filter(Boolean))];
}

/** What each kind of answer is, for the hint under the select. */
const KIND_HINTS: Record<FormFieldKind, string> = {
  text: 'A line of text, such as a name or a model.',
  long_text: 'A few sentences.',
  number: 'An amount or a count. Approval steps can depend on it.',
  date: 'A day on the calendar.',
  yes_no: 'Yes or no. Approval steps can depend on it.',
  choice: 'One of a list you give. Approval steps can depend on it.',
};

/** The body for a type as it is now, with one thing changed — e.g. switched off. */
export function requestTypeInput(type: RequestType, patch: Partial<RequestTypeInput> = {}): RequestTypeInput {
  return {
    name: type.name,
    description: type.description,
    fields: type.fields.map((field) => ({ ...field })),
    needsApproval: type.needsApproval,
    afterApproval: type.afterApproval,
    isActive: type.isActive,
    ...patch,
  };
}

export function RequestTypeDialog({
  existing,
  onClose,
  onSaved,
  onUnauthorized,
}: {
  existing: RequestType | null;
  onClose: () => void;
  onSaved: (saved: RequestType, before: RequestType | null) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (suffix: string) => `${uid}-${suffix}`;
  const nameRef = useRef<HTMLInputElement | null>(null);

  const [name, setName] = useState(existing?.name ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [fields, setFields] = useState<FieldDraft[]>(() => existing?.fields.map(fieldToDraft) ?? []);
  const [needsApproval, setNeedsApproval] = useState(existing?.needsApproval ?? false);
  const [afterApproval, setAfterApproval] = useState<'hr' | 'done'>(existing?.afterApproval ?? 'hr');
  const [isActive, setIsActive] = useState(existing?.isActive ?? true);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [rowErrors, setRowErrors] = useState<Record<number, string[]>>({});

  const updateField = (index: number, patch: Partial<FieldDraft>) =>
    setFields((current) => current.map((field, at) => (at === index ? { ...field, ...patch } : field)));

  const moveField = (index: number, delta: -1 | 1) =>
    setFields((current) => {
      const target = index + delta;
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target]!, next[index]!];
      return next;
    });

  /** Checks what the server would refuse, and builds the body. Null when something is wrong. */
  const build = (): RequestTypeInput | null => {
    const nextFieldErrors: Record<string, string> = {};
    const nextRowErrors: Record<number, string[]> = {};

    const cleanName = name.replace(/\s+/g, ' ').trim();
    if (cleanName.length < 2) nextFieldErrors.name = 'Name the request type.';
    else if (cleanName.length > REQUEST_TYPE_LIMITS.name) {
      nextFieldErrors.name = `Keep the name to ${REQUEST_TYPE_LIMITS.name} characters or fewer.`;
    }
    if (description.trim().length > REQUEST_TYPE_LIMITS.description) {
      nextFieldErrors.description = `Keep the description to ${REQUEST_TYPE_LIMITS.description} characters or fewer.`;
    }

    const seen = new Set<string>();
    const built: FormFieldInput[] = fields.map((draft, index) => {
      const errors: string[] = [];
      const label = draft.label.replace(/\s+/g, ' ').trim();
      if (label.length < 2) errors.push('Name the field.');
      else if (label.length > REQUEST_TYPE_LIMITS.label) {
        errors.push(`Keep the field name to ${REQUEST_TYPE_LIMITS.label} characters or fewer.`);
      } else if (seen.has(label.toLowerCase())) errors.push('Two fields have this name.');
      seen.add(label.toLowerCase());

      const options = draft.kind === 'choice' ? optionsOf(draft.optionsText) : [];
      if (draft.kind === 'choice') {
        if (options.length < 2) errors.push('Give at least two different options, one per line.');
        if (options.length > REQUEST_TYPE_LIMITS.options) errors.push(`At most ${REQUEST_TYPE_LIMITS.options} options.`);
        if (options.some((option) => option.length > REQUEST_TYPE_LIMITS.option)) {
          errors.push(`Keep each option to ${REQUEST_TYPE_LIMITS.option} characters or fewer.`);
        }
      }
      const hint = draft.hint.trim();
      if (hint.length > REQUEST_TYPE_LIMITS.hint) errors.push(`Keep the help text to ${REQUEST_TYPE_LIMITS.hint} characters or fewer.`);
      if (errors.length > 0) nextRowErrors[index] = errors;

      return {
        // An existing field keeps its key; a new one gets one from the server.
        ...(draft.key ? { key: draft.key } : {}),
        label,
        kind: draft.kind,
        required: draft.required,
        options,
        hint: hint || null,
      };
    });

    setFieldErrors(nextFieldErrors);
    setRowErrors(nextRowErrors);
    if (Object.keys(nextFieldErrors).length > 0 || Object.keys(nextRowErrors).length > 0) return null;

    return {
      name: cleanName,
      description: description.trim() || null,
      fields: built,
      needsApproval,
      afterApproval,
      isActive,
    };
  };

  /** The server's field errors, onto the name, the description and the field cards. */
  const placeServerErrors = (errors: Record<string, string>) => {
    const nextFieldErrors: Record<string, string> = {};
    const nextRowErrors: Record<number, string[]> = {};
    const rest: string[] = [];
    for (const [key, message] of Object.entries(errors)) {
      const parts = key.split('.');
      if (key === 'name' || key === 'description') nextFieldErrors[key] = message;
      else if (parts[0] === 'fields' && parts[1] !== undefined && /^\d+$/.test(parts[1])) {
        (nextRowErrors[Number(parts[1])] ??= []).push(message);
      } else rest.push(message);
    }
    setFieldErrors(nextFieldErrors);
    setRowErrors(nextRowErrors);
    setProblems(rest);
  };

  const submit = async () => {
    setError(null);
    setProblems([]);
    const body = build();
    if (!body) {
      setError('Some of this needs a second look — see the highlighted parts.');
      return;
    }

    setSaving(true);
    try {
      const saved = existing
        ? await hrRequestsApi.updateType(existing.id, body)
        : await hrRequestsApi.createType(body);
      onSaved(saved, existing);
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        'Only someone who may edit approval workflows can change request types.',
        'The request type could not be saved.',
      );
      if (message === null) return;
      if (caught instanceof ApiError) placeServerErrors(caught.fieldErrors);
      setError(message);
    } finally {
      setSaving(false);
    }
  };

  const errorLine = (key: string) =>
    fieldErrors[key] ? (
      <p className="field__error" id={id(`${key}-error`)}>
        <Icon name="alert" size={14} />
        {fieldErrors[key]}
      </p>
    ) : null;

  return (
    <HrDialog
      title={existing ? `Edit “${existing.name}”` : 'New request type'}
      eyebrow="Request type"
      sub={
        existing
          ? existing.updatedByName
            ? `Last changed by ${existing.updatedByName}`
            : 'A kind of request employees can raise.'
          : 'A kind of request employees can raise: a few questions, and who approves it.'
      }
      wide
      onClose={onClose}
      initialFocus={nameRef}
    >
      <form
        className="hrl-dialog-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="tc-dialog__body">
          {error ? (
            <FormAlert variant="error">
              {error}
              {problems.length > 0 ? (
                <ul className="hrl-problems">
                  {problems.map((problem) => (
                    <li key={problem}>{problem}</li>
                  ))}
                </ul>
              ) : null}
            </FormAlert>
          ) : null}

          {existing?.isSystem ? (
            <FormAlert variant="info">
              One of the kinds every company starts with. It can be renamed, given a form or approval steps, or
              switched off, but not deleted.
            </FormAlert>
          ) : null}

          {/* ---------------------------------------------------------- about */}
          <div className={`field${fieldErrors.name ? ' field--invalid' : ''}`}>
            <label className="field__label" htmlFor={id('name')}>
              Name
              <span className="field__required" aria-hidden="true">
                *
              </span>
            </label>
            <input
              ref={nameRef}
              id={id('name')}
              className="input"
              maxLength={REQUEST_TYPE_LIMITS.name}
              value={name}
              disabled={saving}
              placeholder="e.g. Salary advance"
              aria-invalid={fieldErrors.name ? true : undefined}
              aria-describedby={fieldErrors.name ? id('name-error') : undefined}
              onChange={(event) => setName(event.target.value)}
            />
            {errorLine('name')}
          </div>

          <div className={`field${fieldErrors.description ? ' field--invalid' : ''}`}>
            <label className="field__label" htmlFor={id('description')}>
              Description (optional)
            </label>
            <textarea
              id={id('description')}
              className="textarea tc-textarea--short"
              maxLength={REQUEST_TYPE_LIMITS.description}
              value={description}
              disabled={saving}
              placeholder="e.g. An advance on next month’s pay, paid back over the following months."
              aria-describedby={fieldErrors.description ? id('description-error') : id('description-hint')}
              onChange={(event) => setDescription(event.target.value)}
            />
            {fieldErrors.description ? (
              errorLine('description')
            ) : (
              <p className="field__hint" id={id('description-hint')}>
                Employees see it when they choose what to ask for.
              </p>
            )}
          </div>

          {/* ----------------------------------------------------------- form */}
          <section className="tc-dialog__section" aria-labelledby={id('form')}>
            <h3 className="tc-dialog__section-title" id={id('form')}>
              The form
            </h3>
            <p className="tc-dialog__note">
              The questions the employee answers when raising it, in this order. With none, they write a subject and
              the details. Every request also has a box for details.
            </p>

            {fields.length === 0 ? (
              <p className="hrw-approvers__empty">No questions yet.</p>
            ) : (
              <ol className="hrw-stages">
                {fields.map((field, index) => {
                  const errors = rowErrors[index] ?? [];
                  const fid = (suffix: string) => id(`field-${field.draftKey}-${suffix}`);
                  return (
                    <li key={field.draftKey} className={`hrw-stage${errors.length > 0 ? ' hrw-stage--invalid' : ''}`}>
                      <div className="hrw-stage__head">
                        <span className="hrw-stage__no">Question {index + 1}</span>
                        <div className="hrw-stage__tools">
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            disabled={saving || index === 0}
                            onClick={() => moveField(index, -1)}
                            aria-label={`Move question ${index + 1} up`}
                          >
                            <Icon name="arrowUp" size={14} />
                          </button>
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm hrw-flip"
                            disabled={saving || index === fields.length - 1}
                            onClick={() => moveField(index, 1)}
                            aria-label={`Move question ${index + 1} down`}
                          >
                            <Icon name="arrowUp" size={14} />
                          </button>
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            disabled={saving}
                            onClick={() => setFields((current) => current.filter((_, at) => at !== index))}
                            aria-label={`Remove question ${index + 1}`}
                          >
                            <Icon name="close" size={14} />
                            Remove
                          </button>
                        </div>
                      </div>

                      {errors.length > 0 ? (
                        <ul className="field__error hrl-problems" role="alert">
                          {errors.map((message) => (
                            <li key={message}>{message}</li>
                          ))}
                        </ul>
                      ) : null}

                      <div className="tc-form__grid">
                        <div className="field">
                          <label className="field__label" htmlFor={fid('label')}>
                            Question
                          </label>
                          <input
                            id={fid('label')}
                            className="input"
                            maxLength={REQUEST_TYPE_LIMITS.label}
                            value={field.label}
                            disabled={saving}
                            placeholder="e.g. Amount"
                            onChange={(event) => updateField(index, { label: event.target.value })}
                          />
                        </div>

                        <div className="field">
                          <label className="field__label" htmlFor={fid('kind')}>
                            Answer
                          </label>
                          <select
                            id={fid('kind')}
                            className="select"
                            value={field.kind}
                            disabled={saving}
                            aria-describedby={fid('kind-hint')}
                            onChange={(event) => updateField(index, { kind: event.target.value as FormFieldKind })}
                          >
                            {FORM_FIELD_KINDS.map((kind) => (
                              <option key={kind} value={kind}>
                                {FORM_FIELD_KIND_LABELS[kind]}
                              </option>
                            ))}
                          </select>
                          <p className="field__hint" id={fid('kind-hint')}>
                            {KIND_HINTS[field.kind]}
                          </p>
                        </div>
                      </div>

                      {field.kind === 'choice' ? (
                        <div className="field">
                          <label className="field__label" htmlFor={fid('options')}>
                            Options
                          </label>
                          <textarea
                            id={fid('options')}
                            className="textarea tc-textarea--short"
                            value={field.optionsText}
                            disabled={saving}
                            placeholder={'Medical\nFamily\nOther'}
                            aria-describedby={fid('options-hint')}
                            onChange={(event) => updateField(index, { optionsText: event.target.value })}
                          />
                          <p className="field__hint" id={fid('options-hint')}>
                            One per line, in the order they are offered — at least two, at most{' '}
                            {REQUEST_TYPE_LIMITS.options}.
                          </p>
                        </div>
                      ) : null}

                      <div className="field">
                        <label className="field__label" htmlFor={fid('hint')}>
                          Help text (optional)
                        </label>
                        <input
                          id={fid('hint')}
                          className="input"
                          maxLength={REQUEST_TYPE_LIMITS.hint}
                          value={field.hint}
                          disabled={saving}
                          placeholder="e.g. In rupees"
                          onChange={(event) => updateField(index, { hint: event.target.value })}
                        />
                      </div>

                      <div className="tc-choice">
                        <label>
                          <input
                            type="checkbox"
                            checked={field.required}
                            disabled={saving}
                            onChange={(event) => updateField(index, { required: event.target.checked })}
                          />
                          <span>Required — it must be answered</span>
                        </label>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}

            <button
              type="button"
              className="btn btn--outline btn--sm hrw-add"
              disabled={saving || fields.length >= REQUEST_TYPE_LIMITS.fields}
              onClick={() => setFields((current) => [...current, newField()])}
            >
              <Icon name="add" size={14} />
              Add a question
            </button>
            {fields.length >= REQUEST_TYPE_LIMITS.fields ? (
              <p className="field__hint">At most {REQUEST_TYPE_LIMITS.fields} questions.</p>
            ) : null}
          </section>

          {/* ------------------------------------------------------- approval */}
          <section className="tc-dialog__section" aria-labelledby={id('approval')}>
            <h3 className="tc-dialog__section-title" id={id('approval')}>
              Approval
            </h3>

            <fieldset className="tc-choice-list">
              <legend>When an employee raises it</legend>
              <div className="tc-choice">
                <label>
                  <input
                    type="radio"
                    name={id('approval-needed')}
                    checked={!needsApproval}
                    disabled={saving}
                    onChange={() => setNeedsApproval(false)}
                  />
                  <span>Goes straight to HR</span>
                </label>
                <label>
                  <input
                    type="radio"
                    name={id('approval-needed')}
                    checked={needsApproval}
                    disabled={saving}
                    onChange={() => setNeedsApproval(true)}
                  />
                  <span>Needs approval first</span>
                </label>
              </div>
            </fieldset>

            {needsApproval ? (
              <>
                <fieldset className="tc-choice-list">
                  <legend>After approval</legend>
                  <div className="tc-choice">
                    <label>
                      <input
                        type="radio"
                        name={id('after')}
                        checked={afterApproval === 'hr'}
                        disabled={saving}
                        onChange={() => setAfterApproval('hr')}
                      />
                      <span>HR then handles it</span>
                    </label>
                    <label>
                      <input
                        type="radio"
                        name={id('after')}
                        checked={afterApproval === 'done'}
                        disabled={saving}
                        onChange={() => setAfterApproval('done')}
                      />
                      <span>Nothing more — approval completes it</span>
                    </label>
                  </div>
                </fieldset>
                <p className="tc-dialog__note">
                  {existing?.needsApproval
                    ? 'Who approves it, and in what order, is set under Edit approval steps.'
                    : 'Its first approval step is the employee’s reporting manager (HR when there is none). You can change who approves, and add steps, once it is saved.'}
                  {afterApproval === 'hr'
                    ? ' Once approved, it comes to HR’s Requests, to be handled like any other.'
                    : ' Once approved, it is done; the employee is told.'}
                </p>
              </>
            ) : (
              <p className="tc-dialog__note">It lands in HR’s Requests, and HR answers it there.</p>
            )}
          </section>

          <div className="tc-choice">
            <label>
              <input
                type="checkbox"
                checked={isActive}
                disabled={saving}
                onChange={(event) => setIsActive(event.target.checked)}
              />
              <span>Switched on — employees can raise it</span>
            </label>
          </div>
        </div>

        <div className="tc-dialog__foot">
          {existing && existing.requestCount > 0 ? (
            <p className="tc-dialog__foot-note">
              Requests already raised keep their answers as they were given.
            </p>
          ) : null}
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={saving} aria-busy={saving || undefined}>
            {saving ? <ButtonSpinner /> : null}
            {existing ? 'Save changes' : 'Add request type'}
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
