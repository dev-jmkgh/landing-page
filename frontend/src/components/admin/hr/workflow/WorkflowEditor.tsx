'use client';

import { useId, useRef, useState } from 'react';
import { ButtonSpinner } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import {
  APPROVER_KINDS,
  APPROVER_KIND_HINTS,
  APPROVER_KIND_LABELS,
  WORKFLOW_LIMITS,
  defaultPoolFor,
  specsForSaving,
  workflowAdminApi,
  type ApproverSpec,
  type ConditionDef,
  type NameLookup,
  type StageDecision,
  type StageDef,
  type WorkflowDefinition,
  type WorkflowOptions,
} from '@/lib/hrWorkflow';
import { HrDialog, writeFailure } from '../leave/shared';
import { ApproverListEditor } from './ApproverListEditor';
import {
  ConditionsEditor,
  conditionToDraft,
  draftToCondition,
  isTypedField,
  type ConditionDraft,
} from './ConditionsEditor';
import { newDraftKey, type WorkflowRefs } from './shared';

/**
 * Creates or edits one approval workflow: its name, priority and on/off switch, the
 * conditions that decide when it applies, and its stages in order.
 *
 * Saving replaces the whole workflow and makes a new version; requests already waiting
 * keep the version they started with. The default workflow of a type is its catch-all, so
 * it has no conditions and stays on — only its name, description and stages change.
 */

type StageDraft = {
  key: string;
  name: string;
  decision: StageDecision;
  approvers: ApproverSpec[];
  escalate: boolean;
  hours: string;
  escalateTo: ApproverSpec[];
  hasFallback: boolean;
  fallback: ApproverSpec[];
};

function stageToDraft(stage: StageDef): StageDraft {
  return {
    key: newDraftKey(),
    name: stage.name,
    decision: stage.decision,
    approvers: stage.approvers,
    escalate: stage.escalateAfterHours !== null,
    hours: stage.escalateAfterHours === null ? '48' : String(stage.escalateAfterHours),
    escalateTo: stage.escalateTo,
    hasFallback: stage.fallback.length > 0,
    fallback: stage.fallback,
  };
}

function newStage(name = ''): StageDraft {
  return {
    key: newDraftKey(),
    name,
    decision: 'any',
    approvers: [],
    escalate: false,
    hours: '48',
    escalateTo: [],
    hasFallback: false,
    fallback: [],
  };
}

function lowerFirst(text: string): string {
  return `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

const PART_WORDS: Record<string, string> = {
  name: 'name',
  approvers: 'who approves',
  escalateTo: 'escalation',
  escalateAfterHours: 'hours before escalating',
  fallback: 'fallback',
  decision: 'how it is decided',
};

export function WorkflowEditor({
  type,
  existing,
  refs,
  names,
  onPersonNamed,
  onClose,
  onSaved,
  onUnauthorized,
}: {
  type: WorkflowOptions['types'][number];
  existing: WorkflowDefinition | null;
  refs: WorkflowRefs;
  names: NameLookup;
  onPersonNamed: (accountId: number, name: string) => void;
  onClose: () => void;
  onSaved: (saved: WorkflowDefinition, message: string) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (suffix: string) => `${uid}-${suffix}`;
  const nameRef = useRef<HTMLInputElement | null>(null);
  const isDefault = existing?.isDefault ?? false;

  const [name, setName] = useState(existing?.name ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [priority, setPriority] = useState(String(existing?.priority ?? 10));
  const [isActive, setIsActive] = useState(existing?.isActive ?? true);
  const formFields = type.formFields ?? [];
  const [conditions, setConditions] = useState<ConditionDraft[]>(
    () => existing?.conditions.map((condition) => conditionToDraft(condition, formFields)) ?? [],
  );
  const [stages, setStages] = useState<StageDraft[]>(
    () => existing?.stages.map(stageToDraft) ?? [{ ...newStage('Reporting manager'), approvers: [{ kind: 'reporting_manager' }] }],
  );

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [conditionErrors, setConditionErrors] = useState<Record<number, string>>({});
  const [stageErrors, setStageErrors] = useState<Record<number, string[]>>({});

  const updateStage = (index: number, patch: Partial<StageDraft>) =>
    setStages((current) => current.map((stage, at) => (at === index ? { ...stage, ...patch } : stage)));

  const moveStage = (index: number, delta: -1 | 1) =>
    setStages((current) => {
      const target = index + delta;
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target]!, next[index]!];
      return next;
    });

  /** Checks what the server would refuse, and builds the body. Null when something is wrong. */
  const build = () => {
    const nextFieldErrors: Record<string, string> = {};
    const nextConditionErrors: Record<number, string> = {};
    const nextStageErrors: Record<number, string[]> = {};

    const trimmedName = name.trim();
    if (trimmedName.length < 3) nextFieldErrors.name = 'Name the workflow (at least 3 characters).';

    const priorityValue = Number(priority);
    if (!isDefault && (!/^\d+$/.test(priority.trim()) || priorityValue > WORKFLOW_LIMITS.priorityMax)) {
      nextFieldErrors.priority = `Use a whole number from 0 to ${WORKFLOW_LIMITS.priorityMax}.`;
    }

    const builtConditions: ConditionDef[] = [];
    if (!isDefault) {
      conditions.forEach((draft, index) => {
        const result = draftToCondition(draft, isTypedField(draft.field, refs, formFields), formFields);
        if (typeof result === 'string') nextConditionErrors[index] = result;
        else builtConditions.push(result);
      });
    }

    const builtStages: StageDef[] = stages.map((stage, index) => {
      const errors: string[] = [];
      if (stage.name.trim().length < 2) errors.push('Name the stage.');
      if (stage.approvers.length === 0) errors.push('Choose who approves this stage.');
      const hours = Number(stage.hours);
      if (stage.escalate) {
        if (!/^\d+$/.test(stage.hours.trim()) || hours < 1 || hours > WORKFLOW_LIMITS.escalateHoursMax) {
          errors.push(`Escalate after 1 to ${WORKFLOW_LIMITS.escalateHoursMax} hours.`);
        }
        if (stage.escalateTo.length === 0) errors.push('Choose whom it escalates to.');
      }
      if (stage.hasFallback && stage.fallback.length === 0) errors.push('Choose the fallback, or untick it.');
      if (errors.length > 0) nextStageErrors[index] = errors;
      // The names `specific` came back with are the server's to give, not to be sent.
      return {
        name: stage.name.trim(),
        decision: stage.decision,
        approvers: specsForSaving(stage.approvers),
        escalateAfterHours: stage.escalate ? hours : null,
        escalateTo: stage.escalate ? specsForSaving(stage.escalateTo) : [],
        fallback: stage.hasFallback ? specsForSaving(stage.fallback) : [],
      };
    });

    setFieldErrors(nextFieldErrors);
    setConditionErrors(nextConditionErrors);
    setStageErrors(nextStageErrors);

    const invalid =
      Object.keys(nextFieldErrors).length > 0 ||
      Object.keys(nextConditionErrors).length > 0 ||
      Object.keys(nextStageErrors).length > 0;
    if (invalid) return null;

    return {
      name: trimmedName,
      description: description.trim() || null,
      priority: isDefault ? 0 : priorityValue,
      isActive: isDefault ? true : isActive,
      conditions: isDefault ? [] : builtConditions,
      stages: builtStages,
    };
  };

  /** Sorts the server's field errors onto the fields, rows and stage cards they belong to. */
  const placeServerErrors = (fields: Record<string, string>) => {
    const nextFieldErrors: Record<string, string> = {};
    const nextConditionErrors: Record<number, string> = {};
    const nextStageErrors: Record<number, string[]> = {};
    const rest: string[] = [];
    for (const [key, message] of Object.entries(fields)) {
      const parts = key.split('.');
      if (['name', 'description', 'priority'].includes(key)) nextFieldErrors[key] = message;
      else if (parts[0] === 'conditions' && parts[1] !== undefined && /^\d+$/.test(parts[1])) {
        nextConditionErrors[Number(parts[1])] = message;
      } else if (parts[0] === 'stages' && parts[1] !== undefined && /^\d+$/.test(parts[1])) {
        const index = Number(parts[1]);
        const part = parts[2] ? PART_WORDS[parts[2]] : undefined;
        (nextStageErrors[index] ??= []).push(part ? `${part.charAt(0).toUpperCase()}${part.slice(1)}: ${message}` : message);
      } else rest.push(message);
    }
    setFieldErrors(nextFieldErrors);
    setConditionErrors(nextConditionErrors);
    setStageErrors(nextStageErrors);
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
        ? await workflowAdminApi.update(existing.id, body)
        : await workflowAdminApi.create({ ...body, workflowType: type.code });
      onSaved(
        saved,
        existing
          ? `“${saved.name}” is saved as version ${saved.version}. Requests already waiting keep the steps they started with.`
          : `“${saved.name}” is added. New ${type.label.toLowerCase()} requests that match it follow it.`,
      );
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        'Only someone who may edit approval workflows can save this.',
        'The workflow could not be saved.',
      );
      if (message === null) return;
      if (caught instanceof ApiError) placeServerErrors(caught.fieldErrors);
      setError(message);
    } finally {
      setSaving(false);
    }
  };

  const fieldClass = (key: string) => `field${fieldErrors[key] ? ' field--invalid' : ''}`;
  const errorLine = (key: string) =>
    fieldErrors[key] ? (
      <p className="field__error" id={id(`${key}-error`)}>
        <Icon name="alert" size={14} />
        {fieldErrors[key]}
      </p>
    ) : null;

  return (
    <HrDialog
      title={existing ? `Edit “${existing.name}”` : `New ${type.label.toLowerCase()} workflow`}
      eyebrow={`${type.label} workflow`}
      sub={
        existing
          ? `Version ${existing.version}${existing.updatedByName ? ` · last changed by ${existing.updatedByName}` : ''}`
          : 'Who approves which requests, in what order.'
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

          {/* ---------------------------------------------------------- about */}
          <div className="tc-form__grid">
            <div className={fieldClass('name')}>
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
                maxLength={120}
                value={name}
                disabled={saving}
                placeholder={`e.g. ${type.label} — long requests`}
                aria-invalid={fieldErrors.name ? true : undefined}
                aria-describedby={fieldErrors.name ? id('name-error') : undefined}
                onChange={(event) => setName(event.target.value)}
              />
              {errorLine('name')}
            </div>

            {isDefault ? null : (
              <div className={fieldClass('priority')}>
                <label className="field__label" htmlFor={id('priority')}>
                  Priority
                </label>
                <input
                  id={id('priority')}
                  className="input"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={WORKFLOW_LIMITS.priorityMax}
                  step={1}
                  value={priority}
                  disabled={saving}
                  aria-invalid={fieldErrors.priority ? true : undefined}
                  aria-describedby={fieldErrors.priority ? id('priority-error') : id('priority-hint')}
                  onChange={(event) => setPriority(event.target.value)}
                />
                {fieldErrors.priority ? (
                  errorLine('priority')
                ) : (
                  <p className="field__hint" id={id('priority-hint')}>
                    Higher numbers are tried first. The first workflow whose conditions all match is used.
                  </p>
                )}
              </div>
            )}
          </div>

          <div className={fieldClass('description')}>
            <label className="field__label" htmlFor={id('description')}>
              Description (optional)
            </label>
            <textarea
              id={id('description')}
              className="textarea tc-textarea--short"
              maxLength={300}
              value={description}
              disabled={saving}
              placeholder="e.g. Leave of more than three days also goes to the department head."
              onChange={(event) => setDescription(event.target.value)}
            />
            {errorLine('description')}
          </div>

          {isDefault ? (
            <FormAlert variant="info">
              This is the default {type.label.toLowerCase()} workflow: it applies to every request no other workflow
              takes, so it has no conditions and is always on. Its stages can be changed.
            </FormAlert>
          ) : (
            <div className="tc-choice">
              <label>
                <input
                  type="checkbox"
                  checked={isActive}
                  disabled={saving}
                  onChange={(event) => setIsActive(event.target.checked)}
                />
                <span>On — new requests can follow it</span>
              </label>
            </div>
          )}

          {/* ----------------------------------------------------- conditions */}
          {isDefault ? null : (
            <section className="tc-dialog__section" aria-labelledby={id('conditions')}>
              <h3 className="tc-dialog__section-title" id={id('conditions')}>
                When it applies
              </h3>
              <p className="tc-dialog__note">
                Every condition must match. With none, it applies to every {type.label.toLowerCase()} request — unless a
                workflow with a higher priority matches first.
              </p>
              <ConditionsEditor
                fields={type.fields}
                formFields={formFields}
                value={conditions}
                onChange={setConditions}
                refs={refs}
                disabled={saving}
                errors={conditionErrors}
              />
            </section>
          )}

          {/* --------------------------------------------------------- stages */}
          <section className="tc-dialog__section" aria-labelledby={id('stages')}>
            <h3 className="tc-dialog__section-title" id={id('stages')}>
              Stages
            </h3>
            <p className="tc-dialog__note">
              A request goes through the stages in order. Each stage must approve before the next one is asked; a
              rejection at any stage ends it.
            </p>

            <details className="hrw-explain">
              <summary>Who can approve — the kinds, in plain words</summary>
              <dl className="hrw-explain__list">
                {APPROVER_KINDS.map((kind) => (
                  <div key={kind} className="hrw-explain__item">
                    <dt>{APPROVER_KIND_LABELS[kind]}</dt>
                    <dd>{APPROVER_KIND_HINTS[kind]}</dd>
                  </div>
                ))}
              </dl>
              <p className="tc-dialog__note">
                Nobody approves their own request: if they would be an approver, they are left out. A reporting manager
                or department head who cannot act (switched off) is skipped, and the stage’s fallback is asked instead.
              </p>
            </details>

            <ol className="hrw-stages">
              {stages.map((stage, index) => {
                const errors = stageErrors[index] ?? [];
                const sid = (suffix: string) => id(`stage-${stage.key}-${suffix}`);
                return (
                  <li key={stage.key} className={`hrw-stage${errors.length > 0 ? ' hrw-stage--invalid' : ''}`}>
                    <div className="hrw-stage__head">
                      <span className="hrw-stage__no">Stage {index + 1}</span>
                      <div className="hrw-stage__tools">
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          disabled={saving || index === 0}
                          onClick={() => moveStage(index, -1)}
                          aria-label={`Move stage ${index + 1} up`}
                        >
                          <Icon name="arrowUp" size={14} />
                        </button>
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm hrw-flip"
                          disabled={saving || index === stages.length - 1}
                          onClick={() => moveStage(index, 1)}
                          aria-label={`Move stage ${index + 1} down`}
                        >
                          <Icon name="arrowUp" size={14} />
                        </button>
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          disabled={saving || stages.length === 1}
                          onClick={() => setStages((current) => current.filter((_, at) => at !== index))}
                          aria-label={`Remove stage ${index + 1}`}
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
                        <label className="field__label" htmlFor={sid('name')}>
                          Stage name
                        </label>
                        <input
                          id={sid('name')}
                          className="input"
                          maxLength={120}
                          value={stage.name}
                          disabled={saving}
                          placeholder="e.g. Department head"
                          onChange={(event) => updateStage(index, { name: event.target.value })}
                        />
                      </div>

                      <fieldset className="tc-choice-list">
                        <legend>When several are asked</legend>
                        <div className="tc-choice">
                          <label>
                            <input
                              type="radio"
                              name={sid('decision')}
                              checked={stage.decision === 'any'}
                              disabled={saving}
                              onChange={() => updateStage(index, { decision: 'any' })}
                            />
                            <span>One approver is enough</span>
                          </label>
                          <label>
                            <input
                              type="radio"
                              name={sid('decision')}
                              checked={stage.decision === 'all'}
                              disabled={saving}
                              onChange={() => updateStage(index, { decision: 'all' })}
                            />
                            <span>Everyone must approve</span>
                          </label>
                        </div>
                      </fieldset>
                    </div>

                    <ApproverListEditor
                      label="Who approves"
                      value={stage.approvers}
                      onChange={(next) => updateStage(index, { approvers: next })}
                      refs={refs}
                      names={names}
                      onPersonNamed={onPersonNamed}
                      disabled={saving}
                      onUnauthorized={onUnauthorized}
                    />

                    <div className="hrw-stage__option">
                      <div className="tc-choice">
                        <label>
                          <input
                            type="checkbox"
                            checked={stage.escalate}
                            disabled={saving}
                            onChange={(event) => updateStage(index, { escalate: event.target.checked })}
                          />
                          <span>If it waits too long, also ask someone else</span>
                        </label>
                      </div>
                      {stage.escalate ? (
                        <div className="hrw-stage__sub">
                          <div className="field hrw-hours">
                            <label className="field__label" htmlFor={sid('hours')}>
                              After how many hours
                            </label>
                            <input
                              id={sid('hours')}
                              className="input input--sm"
                              type="number"
                              inputMode="numeric"
                              min={1}
                              max={WORKFLOW_LIMITS.escalateHoursMax}
                              step={1}
                              value={stage.hours}
                              disabled={saving}
                              onChange={(event) => updateStage(index, { hours: event.target.value })}
                            />
                          </div>
                          <ApproverListEditor
                            label="Also ask"
                            hint="They are added to the stage; whoever was asked first can still decide."
                            value={stage.escalateTo}
                            onChange={(next) => updateStage(index, { escalateTo: next })}
                            refs={refs}
                            names={names}
                            onPersonNamed={onPersonNamed}
                            disabled={saving}
                            onUnauthorized={onUnauthorized}
                          />
                        </div>
                      ) : null}
                    </div>

                    <div className="hrw-stage__option">
                      <div className="tc-choice">
                        <label>
                          <input
                            type="checkbox"
                            checked={stage.hasFallback}
                            disabled={saving}
                            onChange={(event) => updateStage(index, { hasFallback: event.target.checked })}
                          />
                          <span>If nobody above can take it, ask someone else</span>
                        </label>
                      </div>
                      {stage.hasFallback ? (
                        <div className="hrw-stage__sub">
                          <ApproverListEditor
                            label="Ask instead"
                            hint="Used when “Who approves” finds nobody — no reporting manager, no department head."
                            value={stage.fallback}
                            onChange={(next) => updateStage(index, { fallback: next })}
                            refs={refs}
                            names={names}
                            onPersonNamed={onPersonNamed}
                            disabled={saving}
                            onUnauthorized={onUnauthorized}
                          />
                        </div>
                      ) : (
                        <p className="field__hint">
                          Without one, {lowerFirst(names.pool(defaultPoolFor(type.code)))} takes it.
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>

            <button
              type="button"
              className="btn btn--outline btn--sm hrw-add"
              disabled={saving || stages.length >= WORKFLOW_LIMITS.stages}
              onClick={() => setStages((current) => [...current, newStage()])}
            >
              <Icon name="add" size={14} />
              Add a stage
            </button>
            {stages.length >= WORKFLOW_LIMITS.stages ? (
              <p className="field__hint">At most {WORKFLOW_LIMITS.stages} stages.</p>
            ) : null}
          </section>
        </div>

        <div className="tc-dialog__foot">
          {existing ? (
            <p className="tc-dialog__foot-note">
              Saving makes version {existing.version + 1}. Requests already waiting keep the steps they started with.
            </p>
          ) : null}
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={saving} aria-busy={saving || undefined}>
            {saving ? <ButtonSpinner /> : null}
            {existing ? 'Save changes' : 'Add workflow'}
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
