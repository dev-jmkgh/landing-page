'use client';

import { Fragment } from 'react';
import { Icon } from '@/components/ui/Icon';
import type { AnswersInput, FormField, HrRequestAnswer } from '@/lib/hrRequests';

/**
 * A request type's form, filled in — and the answers of a request, read back.
 *
 * Shared by HR raising a request for an employee and by the employee's own "New request" on
 * My HR: both send the same `answers` by field key, and the server checks them again and
 * answers a problem as `answers.<key>`, which lands under the field it is about.
 *
 * Every value is held as typed text while the form is open; `buildAnswers` turns it into
 * what the server takes (a number, a yes/no, a date) and says what is missing first.
 */

/** What is typed, by field key. A yes/no is '' (not answered), 'yes' or 'no'. */
export type AnswerDrafts = Record<string, string>;

const TEXT_MAX = 200;
const LONG_TEXT_MAX = 2000;

/** The error key the server uses for a field. */
export function answerErrorKey(field: Pick<FormField, 'key'>): string {
  return `answers.${field.key}`;
}

/**
 * The answers to send, and what is wrong field by field (`answers.<key>`). A blank answer is
 * left out, as the server reads "not answered".
 */
export function buildAnswers(
  fields: readonly FormField[],
  drafts: AnswerDrafts,
): { answers: AnswersInput; errors: Record<string, string> } {
  const answers: AnswersInput = {};
  const errors: Record<string, string> = {};

  for (const field of fields) {
    const raw = (drafts[field.key] ?? '').trim();
    const errorKey = answerErrorKey(field);
    if (!raw) {
      if (field.required) errors[errorKey] = `${field.label}: this is needed.`;
      continue;
    }
    switch (field.kind) {
      case 'text':
        if (raw.length > TEXT_MAX) errors[errorKey] = `${field.label}: keep it to ${TEXT_MAX} characters or fewer.`;
        else answers[field.key] = raw.replace(/\s+/g, ' ');
        break;
      case 'long_text':
        if (raw.length > LONG_TEXT_MAX) errors[errorKey] = `${field.label}: keep it to ${LONG_TEXT_MAX} characters or fewer.`;
        else answers[field.key] = raw;
        break;
      case 'number': {
        const value = Number(raw.replace(/,/g, ''));
        if (!Number.isFinite(value)) errors[errorKey] = `${field.label}: enter a number.`;
        else answers[field.key] = value;
        break;
      }
      case 'date':
        if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) errors[errorKey] = `${field.label}: choose a date.`;
        else answers[field.key] = raw;
        break;
      case 'yes_no':
        answers[field.key] = raw === 'yes';
        break;
      case 'choice':
        if (!field.options.includes(raw)) errors[errorKey] = `${field.label}: choose one of the options.`;
        else answers[field.key] = raw;
        break;
    }
  }

  return { answers, errors };
}

/** The form's questions, one field each, with the server's or the screen's message under each. */
export function RequestFormFields({
  fields,
  values,
  onChange,
  errors,
  disabled = false,
  idPrefix,
}: {
  fields: readonly FormField[];
  values: AnswerDrafts;
  onChange: (key: string, value: string) => void;
  /** Keyed `answers.<key>`, as the server sends them. */
  errors: Record<string, string | undefined>;
  disabled?: boolean;
  /** Makes the ids unique on the page (a `useId()`). */
  idPrefix: string;
}) {
  if (fields.length === 0) return null;

  return (
    <div className="hrq-form">
      {fields.map((field) => {
        const id = `${idPrefix}-answer-${field.key}`;
        const error = errors[answerErrorKey(field)];
        const describedBy = error ? `${id}-error` : field.hint ? `${id}-hint` : undefined;
        const value = values[field.key] ?? '';
        const common = {
          id,
          disabled,
          'aria-invalid': error ? true : undefined,
          'aria-describedby': describedBy,
          'aria-required': field.required || undefined,
        } as const;

        let control;
        switch (field.kind) {
          case 'long_text':
            control = (
              <textarea
                {...common}
                className="textarea tc-textarea--short"
                maxLength={LONG_TEXT_MAX}
                value={value}
                onChange={(event) => onChange(field.key, event.target.value)}
              />
            );
            break;
          case 'number':
            control = (
              <input
                {...common}
                className="input"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={value}
                onChange={(event) => onChange(field.key, event.target.value)}
              />
            );
            break;
          case 'date':
            control = (
              <input
                {...common}
                className="input"
                type="date"
                value={value}
                onChange={(event) => onChange(field.key, event.target.value)}
              />
            );
            break;
          case 'yes_no':
            control = (
              <select
                {...common}
                className="select"
                value={value}
                onChange={(event) => onChange(field.key, event.target.value)}
              >
                <option value="">{field.required ? 'Choose…' : 'Not answered'}</option>
                <option value="yes">Yes</option>
                <option value="no">No</option>
              </select>
            );
            break;
          case 'choice':
            control = (
              <select
                {...common}
                className="select"
                value={value}
                onChange={(event) => onChange(field.key, event.target.value)}
              >
                <option value="">{field.required ? 'Choose…' : 'Not answered'}</option>
                {field.options.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            );
            break;
          default:
            control = (
              <input
                {...common}
                className="input"
                maxLength={TEXT_MAX}
                value={value}
                onChange={(event) => onChange(field.key, event.target.value)}
              />
            );
        }

        return (
          <div
            key={field.key}
            className={`field${field.kind === 'long_text' ? ' hrq-form__wide' : ''}${error ? ' field--invalid' : ''}`}
          >
            <label className="field__label" htmlFor={id}>
              {field.label}
              {field.required ? (
                <span className="field__required" aria-hidden="true">
                  *
                </span>
              ) : (
                <span className="hrq-form__optional"> (optional)</span>
              )}
            </label>
            {control}
            {error ? (
              <p className="field__error" id={`${id}-error`} role="alert">
                <Icon name="alert" size={14} />
                {error}
              </p>
            ) : field.hint ? (
              <p className="field__hint" id={`${id}-hint`}>
                {field.hint}
              </p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** A request's answers, label and value, as they were asked. Nothing for a type without a form. */
export function AnswerList({ answers }: { answers: readonly HrRequestAnswer[] }) {
  if (answers.length === 0) return null;
  return (
    <dl className="tc-facts">
      {answers.map((answer) => (
        <Fragment key={answer.key}>
          <dt>{answer.label}</dt>
          <dd>
            {answer.value === null ? (
              <span className="tc-muted">Not answered</span>
            ) : (
              <span className={answer.kind === 'long_text' ? 'tc-prewrap' : undefined}>{answer.text}</span>
            )}
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}
