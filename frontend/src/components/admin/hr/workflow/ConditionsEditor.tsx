'use client';

import { useId } from 'react';
import { Icon } from '@/components/ui/Icon';
import { HR_EMPLOYMENT_STATUSES } from '@/lib/hr';
import {
  CONDITION_OPERATOR_LABELS,
  EMPLOYMENT_STATUS_WORDS,
  WORKFLOW_LIMITS,
  conditionFieldLabel,
  formFieldOf,
  isBooleanCondition,
  isFormConditionKey,
  isNumericCondition,
  operatorsFor,
  type ConditionDef,
  type ConditionField,
  type ConditionKey,
  type ConditionOperator,
  type FormConditionField,
} from '@/lib/hrWorkflow';
import { newDraftKey, type WorkflowRefs } from './shared';

/**
 * A workflow's conditions, as rows of field / operator / value. All of them must hold for
 * the workflow to apply. The value control follows the field: yes/no for the yes-or-no
 * facts, a number for days and minutes, a pick-list for departments, leave types and
 * employment status (several at once for "is one of").
 *
 * A request type's workflow can also test the answers on its form (`form.<key>`): a number
 * is compared like days, a choice is picked from the field's own options, a yes/no is yes or no.
 */

export type ConditionDraft = {
  key: string;
  field: ConditionKey;
  operator: ConditionOperator;
  /** One value, a number typed, or for numbers under "is one of" a comma-separated list. */
  value: string;
  /** The values ticked under "is one of", for a field with a pick-list. */
  values: string[];
};

type Choice = { value: string; label: string };

/** Whether the field's value is sent as text (employment status, a form choice) rather than an id or number. */
function isTextValued(field: ConditionKey, formFields: readonly FormConditionField[]): boolean {
  return field === 'employment_status' || formFieldOf(field, formFields)?.kind === 'choice';
}

/** The pick-list for a field, or null when it is typed (numbers, or a list this account cannot read). */
function choicesFor(field: ConditionKey, refs: WorkflowRefs, formFields: readonly FormConditionField[]): Choice[] | null {
  if (isFormConditionKey(field)) {
    const form = formFieldOf(field, formFields);
    return form?.kind === 'choice' ? form.options.map((option) => ({ value: option, label: option })) : null;
  }
  if (field === 'employment_status') {
    return HR_EMPLOYMENT_STATUSES.map((status) => ({ value: status, label: EMPLOYMENT_STATUS_WORDS[status] ?? status }));
  }
  if (field === 'department_id') {
    return refs.departments
      ? refs.departments.map((department) => ({
          value: String(department.id),
          label: department.isActive ? department.name : `${department.name} (switched off)`,
        }))
      : null;
  }
  if (field === 'leave_type_id') {
    return refs.leaveTypes
      ? refs.leaveTypes
          .filter((type) => type.kind === 'leave')
          .map((type) => ({ value: String(type.id), label: type.isActive ? type.name : `${type.name} (switched off)` }))
      : null;
  }
  return null;
}

export function conditionToDraft(condition: ConditionDef, formFields: readonly FormConditionField[] = []): ConditionDraft {
  const base = { key: newDraftKey(), field: condition.field, operator: condition.operator };
  if (Array.isArray(condition.value)) {
    return isNumericCondition(condition.field, formFields)
      ? { ...base, value: condition.value.join(', '), values: [] }
      : { ...base, value: '', values: condition.value.map(String) };
  }
  if (typeof condition.value === 'boolean') return { ...base, value: condition.value ? 'true' : 'false', values: [] };
  return { ...base, value: String(condition.value), values: [] };
}

export function newConditionDraft(field: ConditionKey, formFields: readonly FormConditionField[] = []): ConditionDraft {
  const operator = operatorsFor(field, formFields)[0]!;
  return {
    key: newDraftKey(),
    field,
    operator,
    value: isBooleanCondition(field, formFields) ? 'true' : '',
    values: [],
  };
}

/** A number as typed; commas between thousands are allowed ("50,000"). */
function parseNumber(text: string): number | null {
  const trimmed = text.trim().replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/** The condition to send, or the sentence that says what is missing. */
export function draftToCondition(
  draft: ConditionDraft,
  typed: boolean,
  formFields: readonly FormConditionField[] = [],
): ConditionDef | string {
  const label = conditionFieldLabel(draft.field, formFields);
  if (isFormConditionKey(draft.field) && !formFieldOf(draft.field, formFields)) {
    return `${label}: choose something the form still asks, or remove this condition.`;
  }
  if (isBooleanCondition(draft.field, formFields)) {
    return { field: draft.field, operator: 'eq', value: draft.value === 'true' };
  }
  const textValued = isTextValued(draft.field, formFields);
  const numeric = isNumericCondition(draft.field, formFields) || (typed && !textValued);
  if (draft.operator === 'in') {
    if (numeric) {
      // Numbers in a list are separated by commas or spaces, so thousands are written without commas.
      const parts = draft.value.split(/[\s,]+/).filter(Boolean);
      const numbers = parts.map(parseNumber);
      if (parts.length === 0 || numbers.some((value) => value === null)) {
        return `${label}: list the numbers, separated by commas.`;
      }
      return { field: draft.field, operator: 'in', value: numbers as number[] };
    }
    if (draft.values.length === 0) return `${label}: tick at least one.`;
    return {
      field: draft.field,
      operator: 'in',
      value: textValued ? draft.values : draft.values.map(Number),
    };
  }
  if (numeric) {
    const value = parseNumber(draft.value);
    if (value === null) return `${label}: enter a number.`;
    return { field: draft.field, operator: draft.operator, value };
  }
  if (!draft.value) return `${label}: choose a value.`;
  return {
    field: draft.field,
    operator: draft.operator,
    value: textValued ? draft.value : Number(draft.value),
  };
}

/** Whether a field's value is typed rather than picked, on this screen. */
export function isTypedField(
  field: ConditionKey,
  refs: WorkflowRefs,
  formFields: readonly FormConditionField[] = [],
): boolean {
  return !isBooleanCondition(field, formFields) && choicesFor(field, refs, formFields) === null;
}

export function ConditionsEditor({
  fields,
  formFields = [],
  value,
  onChange,
  refs,
  disabled = false,
  errors,
}: {
  /** The fixed facts this workflow type can test. */
  fields: ConditionField[];
  /** A request type's form answers it can test as well. */
  formFields?: readonly FormConditionField[];
  value: ConditionDraft[];
  onChange: (next: ConditionDraft[]) => void;
  refs: WorkflowRefs;
  disabled?: boolean;
  /** By row index: what is wrong with it. */
  errors: Record<number, string>;
}) {
  const uid = useId();

  const update = (index: number, patch: Partial<ConditionDraft>) =>
    onChange(value.map((draft, at) => (at === index ? { ...draft, ...patch } : draft)));

  const changeField = (index: number, field: ConditionKey) => {
    const fresh = newConditionDraft(field, formFields);
    update(index, { field, operator: fresh.operator, value: fresh.value, values: [] });
  };

  const changeOperator = (index: number, operator: ConditionOperator) => {
    const draft = value[index]!;
    const picked = choicesFor(draft.field, refs, formFields) !== null;
    if (picked && operator === 'in' && draft.operator !== 'in') {
      update(index, { operator, values: draft.value ? [draft.value] : [], value: '' });
    } else if (picked && operator !== 'in' && draft.operator === 'in') {
      update(index, { operator, value: draft.values[0] ?? '', values: [] });
    } else {
      update(index, { operator });
    }
  };

  if (fields.length === 0 && formFields.length === 0) {
    return <p className="tc-dialog__note">Requests of this type have nothing a condition can test.</p>;
  }

  const firstField: ConditionKey = fields[0] ?? formFields[0]!.field;

  return (
    <div className="hrw-conditions">
      {value.length === 0 ? (
        <p className="hrw-approvers__empty">No conditions: this workflow applies to every request of its type.</p>
      ) : (
        <ol className="hrw-conditions__list">
          {value.map((draft, index) => {
            const choices = choicesFor(draft.field, refs, formFields);
            const isBoolean = isBooleanCondition(draft.field, formFields);
            const isFormNumber = isFormConditionKey(draft.field) && isNumericCondition(draft.field, formFields);
            // A condition on an answer the form no longer asks: listed so it can be changed or removed.
            const missing = isFormConditionKey(draft.field) && !formFieldOf(draft.field, formFields);
            const rowId = `${uid}-${draft.key}`;
            const error = errors[index];
            return (
              <li key={draft.key} className={`hrw-condition${error ? ' field--invalid' : ''}`}>
                <span className="hrw-condition__join" aria-hidden="true">
                  {index === 0 ? 'When' : 'and'}
                </span>
                <div className="field">
                  <label className="sr-only" htmlFor={`${rowId}-field`}>
                    Condition {index + 1}: what it tests
                  </label>
                  <select
                    id={`${rowId}-field`}
                    className="select select--sm"
                    value={draft.field}
                    disabled={disabled}
                    onChange={(event) => changeField(index, event.target.value as ConditionKey)}
                  >
                    {formFields.length > 0 ? (
                      <optgroup label="About the employee">
                        {fields.map((field) => (
                          <option key={field} value={field}>
                            {conditionFieldLabel(field)}
                          </option>
                        ))}
                      </optgroup>
                    ) : (
                      fields.map((field) => (
                        <option key={field} value={field}>
                          {conditionFieldLabel(field)}
                        </option>
                      ))
                    )}
                    {formFields.length > 0 ? (
                      <optgroup label="Answers on the form">
                        {formFields.map((field) => (
                          <option key={field.field} value={field.field}>
                            {field.label}
                          </option>
                        ))}
                      </optgroup>
                    ) : null}
                    {missing ? <option value={draft.field}>{conditionFieldLabel(draft.field, formFields)}</option> : null}
                  </select>
                </div>

                <div className="field">
                  <label className="sr-only" htmlFor={`${rowId}-operator`}>
                    Condition {index + 1}: how it compares
                  </label>
                  <select
                    id={`${rowId}-operator`}
                    className="select select--sm"
                    value={draft.operator}
                    disabled={disabled || isBoolean}
                    onChange={(event) => changeOperator(index, event.target.value as ConditionOperator)}
                  >
                    {operatorsFor(draft.field, formFields).map((operator) => (
                      <option key={operator} value={operator}>
                        {CONDITION_OPERATOR_LABELS[operator]}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field hrw-condition__value">
                  {isBoolean ? (
                    <>
                      <label className="sr-only" htmlFor={`${rowId}-value`}>
                        Condition {index + 1}: yes or no
                      </label>
                      <select
                        id={`${rowId}-value`}
                        className="select select--sm"
                        value={draft.value}
                        disabled={disabled}
                        onChange={(event) => update(index, { value: event.target.value })}
                      >
                        <option value="true">Yes</option>
                        <option value="false">No</option>
                      </select>
                    </>
                  ) : choices && draft.operator === 'in' ? (
                    <fieldset className="hrw-multi" disabled={disabled}>
                      <legend className="sr-only">Condition {index + 1}: the values, any of which matches</legend>
                      {choices.length === 0 ? <p className="tc-dialog__note">Nothing to choose from yet.</p> : null}
                      {choices.map((choice) => (
                        <div key={choice.value} className="tc-choice">
                          <label>
                            <input
                              type="checkbox"
                              checked={draft.values.includes(choice.value)}
                              onChange={(event) =>
                                update(index, {
                                  values: event.target.checked
                                    ? [...draft.values, choice.value]
                                    : draft.values.filter((item) => item !== choice.value),
                                })
                              }
                            />
                            <span>{choice.label}</span>
                          </label>
                        </div>
                      ))}
                    </fieldset>
                  ) : choices ? (
                    <>
                      <label className="sr-only" htmlFor={`${rowId}-value`}>
                        Condition {index + 1}: the value
                      </label>
                      <select
                        id={`${rowId}-value`}
                        className="select select--sm"
                        value={draft.value}
                        disabled={disabled}
                        onChange={(event) => update(index, { value: event.target.value })}
                      >
                        <option value="">Choose…</option>
                        {choices.map((choice) => (
                          <option key={choice.value} value={choice.value}>
                            {choice.label}
                          </option>
                        ))}
                      </select>
                    </>
                  ) : (
                    <>
                      <label className="sr-only" htmlFor={`${rowId}-value`}>
                        Condition {index + 1}: {draft.operator === 'in' ? 'the numbers, separated by commas' : 'the number'}
                      </label>
                      <input
                        id={`${rowId}-value`}
                        className="input input--sm"
                        type={draft.operator === 'in' ? 'text' : 'number'}
                        inputMode={draft.operator === 'in' ? 'text' : 'decimal'}
                        min={0}
                        step="any"
                        value={draft.value}
                        disabled={disabled}
                        placeholder={
                          draft.operator === 'in'
                            ? isFormNumber
                              ? 'e.g. 10000, 25000'
                              : 'e.g. 1, 2, 3'
                            : draft.field === 'minutes'
                              ? 'minutes'
                              : ''
                        }
                        onChange={(event) => update(index, { value: event.target.value })}
                      />
                    </>
                  )}
                </div>

                {disabled ? null : (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm hrw-condition__remove"
                    onClick={() => onChange(value.filter((_, at) => at !== index))}
                    aria-label={`Remove condition ${index + 1}`}
                  >
                    <Icon name="close" size={14} />
                  </button>
                )}

                {error ? (
                  <p className="field__error hrw-condition__error" role="alert">
                    <Icon name="alert" size={14} />
                    {error}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}

      {disabled ? null : (
        <button
          type="button"
          className="btn btn--outline btn--sm hrw-add"
          disabled={value.length >= WORKFLOW_LIMITS.conditions}
          onClick={() => onChange([...value, newConditionDraft(firstField, formFields)])}
        >
          <Icon name="add" size={14} />
          Add a condition
        </button>
      )}
      {value.length >= WORKFLOW_LIMITS.conditions ? (
        <p className="field__hint">At most {WORKFLOW_LIMITS.conditions} conditions.</p>
      ) : null}
    </div>
  );
}
