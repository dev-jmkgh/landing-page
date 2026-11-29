'use client';

import { useId, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import {
  APPROVER_KINDS,
  APPROVER_KIND_HINTS,
  APPROVER_KIND_LABELS,
  WORKFLOW_LIMITS,
  describeApprover,
  managerLevelLabel,
  namedPerson,
  poolLabel,
  type ApproverKind,
  type ApproverSpec,
  type NameLookup,
} from '@/lib/hrWorkflow';
import { Tag } from '../../telecalling/shared';
import { EmployeePicker } from '../leave/EmployeePicker';
import { accountSearch, type WorkflowRefs } from './shared';

/**
 * One list of approvers — a stage's approvers, its escalation, or its fallback — as chips,
 * with a row to add another: choose the kind, then whatever that kind needs (a level, a
 * person, a group, a pool).
 *
 * Named people are kept in one `specific` entry, shown one chip per person. Adding the same
 * thing twice does nothing.
 */

const LEVELS = Array.from({ length: WORKFLOW_LIMITS.managerLevels }, (_, index) => index + 1);

function sameSpec(a: ApproverSpec, b: ApproverSpec): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'manager_level' && b.kind === 'manager_level') return a.level === b.level;
  if (a.kind === 'group' && b.kind === 'group') return a.groupId === b.groupId;
  if (a.kind === 'permission' && b.kind === 'permission') return a.code === b.code;
  return a.kind === 'reporting_manager' || a.kind === 'department_head';
}

export function ApproverListEditor({
  label,
  hint,
  value,
  onChange,
  refs,
  names,
  onPersonNamed,
  disabled = false,
  error,
  onUnauthorized,
}: {
  label: string;
  hint?: string;
  value: ApproverSpec[];
  onChange: (next: ApproverSpec[]) => void;
  refs: WorkflowRefs;
  names: NameLookup;
  onPersonNamed: (accountId: number, name: string) => void;
  disabled?: boolean;
  error?: string | null;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const [kind, setKind] = useState<ApproverKind>('reporting_manager');
  const [level, setLevel] = useState(2);
  const [groupId, setGroupId] = useState('');
  const [pool, setPool] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const full = value.length >= WORKFLOW_LIMITS.approversPerList;
  const specificIndex = value.findIndex((spec) => spec.kind === 'specific');
  const specific =
    specificIndex >= 0 ? (value[specificIndex] as Extract<ApproverSpec, { kind: 'specific' }>) : null;
  const people = specific?.accountIds ?? [];
  const activeGroups = refs.groups.filter((group) => group.isActive);

  /** The named-people entry with these ids, keeping the names it came back with. */
  const withPeople = (accountIds: number[]): ApproverSpec => ({
    kind: 'specific',
    accountIds,
    ...(specific?.people ? { people: specific.people.filter((person) => accountIds.includes(person.accountId)) } : {}),
  });

  const add = (spec: ApproverSpec) => {
    setNotice(null);
    if (value.some((existing) => sameSpec(existing, spec))) {
      setNotice('That is already in the list.');
      return;
    }
    if (full) {
      setNotice(`At most ${WORKFLOW_LIMITS.approversPerList} entries in one list.`);
      return;
    }
    onChange([...value, spec]);
  };

  const addPerson = (accountId: number, name: string) => {
    setNotice(null);
    onPersonNamed(accountId, name);
    if (people.includes(accountId)) {
      setNotice(`${name} is already in the list.`);
      return;
    }
    if (specificIndex >= 0) {
      if (people.length >= WORKFLOW_LIMITS.peoplePerSpec) {
        setNotice(`At most ${WORKFLOW_LIMITS.peoplePerSpec} people by name.`);
        return;
      }
      onChange(value.map((spec, index) => (index === specificIndex ? withPeople([...people, accountId]) : spec)));
      return;
    }
    add({ kind: 'specific', accountIds: [accountId] });
  };

  const removeAt = (index: number) => onChange(value.filter((_, at) => at !== index));

  const removePerson = (accountId: number) => {
    const rest = people.filter((id) => id !== accountId);
    if (rest.length === 0) removeAt(specificIndex);
    else onChange(value.map((spec, index) => (index === specificIndex ? withPeople(rest) : spec)));
  };

  const listId = `${uid}-list`;

  return (
    <div className={`hrw-approvers${error ? ' field--invalid' : ''}`} role="group" aria-labelledby={`${uid}-label`}>
      <p className="hrw-approvers__label" id={`${uid}-label`}>
        {label}
      </p>
      {hint ? <p className="field__hint hrw-approvers__hint">{hint}</p> : null}

      {value.length === 0 ? (
        <p className="hrw-approvers__empty">Nobody yet.</p>
      ) : (
        <ul className="hrw-chips" id={listId} aria-label={label}>
          {value.flatMap((spec, index) =>
            spec.kind === 'specific'
              ? spec.accountIds.map((accountId) => {
                  const person = namedPerson(spec, accountId, names);
                  return (
                    <li
                      key={`p-${accountId}`}
                      className="hrw-chip"
                      data-kind="specific"
                      data-off={person.active ? undefined : 'true'}
                    >
                      <span className="hrw-chip__kind">Person</span>
                      <span className="hrw-chip__text">{person.name}</span>
                      {person.active ? null : (
                        <Tag tone="warn">Switched off — cannot approve</Tag>
                      )}
                      {disabled ? null : (
                        <button
                          type="button"
                          className="hrw-chip__remove"
                          onClick={() => removePerson(accountId)}
                          aria-label={`Remove ${person.name}`}
                        >
                          <Icon name="close" size={12} />
                        </button>
                      )}
                    </li>
                  );
                })
              : [
                  <li key={`${spec.kind}-${index}`} className="hrw-chip" data-kind={spec.kind}>
                    <span className="hrw-chip__kind">{APPROVER_KIND_LABELS[spec.kind]}</span>
                    <span className="hrw-chip__text">{describeApprover(spec, names).join(', ')}</span>
                    {disabled ? null : (
                      <button
                        type="button"
                        className="hrw-chip__remove"
                        onClick={() => removeAt(index)}
                        aria-label={`Remove ${describeApprover(spec, names).join(', ')}`}
                      >
                        <Icon name="close" size={12} />
                      </button>
                    )}
                  </li>,
                ],
          )}
        </ul>
      )}

      {disabled ? null : (
        <div className="hrw-approvers__add">
          <div className="hrw-approvers__row">
            <div className="field hrw-approvers__kind">
              <label className="field__label" htmlFor={`${uid}-kind`}>
                Add
              </label>
              <select
                id={`${uid}-kind`}
                className="select select--sm"
                value={kind}
                onChange={(event) => {
                  setKind(event.target.value as ApproverKind);
                  setNotice(null);
                }}
              >
                {APPROVER_KINDS.map((option) => (
                  <option key={option} value={option}>
                    {APPROVER_KIND_LABELS[option]}
                  </option>
                ))}
              </select>
            </div>

            {kind === 'manager_level' ? (
              <div className="field hrw-approvers__value">
                <label className="field__label" htmlFor={`${uid}-level`}>
                  Level
                </label>
                <select
                  id={`${uid}-level`}
                  className="select select--sm"
                  value={level}
                  onChange={(event) => setLevel(Number(event.target.value))}
                >
                  {LEVELS.map((option) => (
                    <option key={option} value={option}>
                      {managerLevelLabel(option)}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {kind === 'group' ? (
              <div className="field hrw-approvers__value">
                <label className="field__label" htmlFor={`${uid}-group`}>
                  Group
                </label>
                <select
                  id={`${uid}-group`}
                  className="select select--sm"
                  value={groupId}
                  onChange={(event) => setGroupId(event.target.value)}
                >
                  <option value="">{activeGroups.length === 0 ? 'No groups yet' : 'Choose a group…'}</option>
                  {activeGroups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name} ({group.members.length} {group.members.length === 1 ? 'member' : 'members'})
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {kind === 'permission' ? (
              <div className="field hrw-approvers__value">
                <label className="field__label" htmlFor={`${uid}-pool`}>
                  Pool
                </label>
                <select
                  id={`${uid}-pool`}
                  className="select select--sm"
                  value={pool}
                  onChange={(event) => setPool(event.target.value)}
                >
                  <option value="">Choose who…</option>
                  {refs.options.pools.map((option) => (
                    <option key={option.code} value={option.code}>
                      {poolLabel(option.label)}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {kind !== 'specific' ? (
              <button
                type="button"
                className="btn btn--outline btn--sm hrw-approvers__button"
                disabled={(kind === 'group' && !groupId) || (kind === 'permission' && !pool)}
                onClick={() => {
                  if (kind === 'reporting_manager') add({ kind: 'reporting_manager' });
                  else if (kind === 'department_head') add({ kind: 'department_head' });
                  else if (kind === 'manager_level') add({ kind: 'manager_level', level });
                  else if (kind === 'group' && groupId) {
                    add({ kind: 'group', groupId: Number(groupId) });
                    setGroupId('');
                  } else if (kind === 'permission' && pool) {
                    add({ kind: 'permission', code: pool });
                    setPool('');
                  }
                }}
              >
                <Icon name="add" size={14} />
                Add
              </button>
            ) : null}
          </div>

          {kind === 'specific' ? (
            <EmployeePicker
              label="Person"
              value={null}
              onChange={(option) => {
                if (option) addPerson(option.id, option.name);
              }}
              search={accountSearch}
              inline
              placeholder="Name, email or employee code"
              hint="Anyone with a switched-on account, HR staff included."
              onUnauthorized={onUnauthorized}
            />
          ) : null}

          <p className="field__hint hrw-approvers__explain">{APPROVER_KIND_HINTS[kind]}</p>
          {kind === 'group' && refs.groupsTotal > refs.groups.length ? (
            <p className="field__hint">The first {refs.groups.length} groups by name are listed.</p>
          ) : null}
          {notice ? (
            <p className="field__hint" role="status">
              {notice}
            </p>
          ) : null}
        </div>
      )}

      {error ? (
        <p className="field__error" role="alert">
          <Icon name="alert" size={14} />
          {error}
        </p>
      ) : null}
    </div>
  );
}
