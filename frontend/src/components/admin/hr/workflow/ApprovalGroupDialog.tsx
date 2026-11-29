'use client';

import { useId, useRef, useState } from 'react';
import { ButtonSpinner } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { WORKFLOW_LIMITS, workflowAdminApi, type ApprovalGroup } from '@/lib/hrWorkflow';
import { EmployeePicker } from '../leave/EmployeePicker';
import { HrDialog, writeFailure } from '../leave/shared';
import { accountSearch } from './shared';

/**
 * Creates or edits an approval group: a named list of people a workflow stage can ask
 * together. Members are accounts, so HR staff without an HR profile can be in one.
 */

type Member = { accountId: number; name: string; detail: string };

export function ApprovalGroupDialog({
  existing,
  onClose,
  onSaved,
  onUnauthorized,
}: {
  existing: ApprovalGroup | null;
  onClose: () => void;
  onSaved: (saved: ApprovalGroup, message: string) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (suffix: string) => `${uid}-${suffix}`;
  const nameRef = useRef<HTMLInputElement | null>(null);

  const [name, setName] = useState(existing?.name ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [isActive, setIsActive] = useState(existing?.isActive ?? true);
  const [members, setMembers] = useState<Member[]>(
    () => existing?.members.map((member) => ({ accountId: member.accountId, name: member.name, detail: member.email })) ?? [],
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [pickNotice, setPickNotice] = useState<string | null>(null);

  const full = members.length >= WORKFLOW_LIMITS.groupMembers;

  const submit = async () => {
    setError(null);
    const trimmed = name.trim();
    if (trimmed.length < 2) {
      setFieldErrors({ name: 'Name the group.' });
      setError('Some of this needs a second look.');
      return;
    }
    setFieldErrors({});
    setSaving(true);
    try {
      const body = {
        name: trimmed,
        description: description.trim() || null,
        isActive,
        memberAccountIds: members.map((member) => member.accountId),
      };
      const saved = existing
        ? await workflowAdminApi.updateGroup(existing.id, body)
        : await workflowAdminApi.createGroup(body);
      onSaved(
        saved,
        existing
          ? `“${saved.name}” is saved, with ${saved.members.length} ${saved.members.length === 1 ? 'member' : 'members'}.`
          : `“${saved.name}” is added. A workflow stage can now ask it.`,
      );
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        'Only someone who may edit approval workflows can change groups.',
        'The group could not be saved.',
      );
      if (message === null) return;
      if (caught instanceof ApiError) setFieldErrors(caught.fieldErrors);
      setError(message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <HrDialog
      title={existing ? `Edit “${existing.name}”` : 'New approval group'}
      eyebrow="Approval group"
      sub={
        existing && existing.usedBy.length > 0
          ? `Used by ${existing.usedBy.join(', ')}`
          : 'People a workflow stage can ask together.'
      }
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
          {error ? <FormAlert variant="error">{error}</FormAlert> : null}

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
              maxLength={120}
              value={name}
              disabled={saving}
              placeholder="e.g. Finance approvers"
              aria-invalid={fieldErrors.name ? true : undefined}
              onChange={(event) => setName(event.target.value)}
            />
            {fieldErrors.name ? (
              <p className="field__error">
                <Icon name="alert" size={14} />
                {fieldErrors.name}
              </p>
            ) : null}
          </div>

          <div className="field">
            <label className="field__label" htmlFor={id('description')}>
              Description (optional)
            </label>
            <textarea
              id={id('description')}
              className="textarea tc-textarea--short"
              maxLength={300}
              value={description}
              disabled={saving}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>

          <div className="tc-choice">
            <label>
              <input
                type="checkbox"
                checked={isActive}
                disabled={saving}
                onChange={(event) => setIsActive(event.target.checked)}
              />
              <span>On — workflows can ask it</span>
            </label>
          </div>
          {existing && existing.isActive && !isActive && existing.usedBy.length > 0 ? (
            <p className="field__hint">
              It is used by {existing.usedBy.join(', ')}. Change those workflows before switching it off.
            </p>
          ) : null}

          <section className="tc-dialog__section" aria-labelledby={id('members')}>
            <h3 className="tc-dialog__section-title" id={id('members')}>
              Members ({members.length})
            </h3>
            {members.length === 0 ? (
              <p className="hrw-approvers__empty">Nobody yet. A group with no members asks nobody.</p>
            ) : (
              <ul className="hrw-chips" aria-label="Members">
                {members.map((member) => (
                  <li key={member.accountId} className="hrw-chip" data-kind="specific">
                    <span className="hrw-chip__text">{member.name}</span>
                    {member.detail ? <span className="hrw-chip__kind">{member.detail}</span> : null}
                    {saving ? null : (
                      <button
                        type="button"
                        className="hrw-chip__remove"
                        onClick={() => setMembers((current) => current.filter((item) => item.accountId !== member.accountId))}
                        aria-label={`Remove ${member.name}`}
                      >
                        <Icon name="close" size={12} />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}

            <EmployeePicker
              label="Add a member"
              value={null}
              disabled={saving || full}
              onChange={(option) => {
                if (!option) return;
                if (members.some((member) => member.accountId === option.id)) {
                  setPickNotice(`${option.name} is already a member.`);
                  return;
                }
                setPickNotice(null);
                setMembers((current) => [
                  ...current,
                  { accountId: option.id, name: option.name, detail: option.employeeCode || option.email },
                ]);
              }}
              search={accountSearch}
              inline
              hint={
                full
                  ? `At most ${WORKFLOW_LIMITS.groupMembers} members.`
                  : 'Anyone with a switched-on account, HR staff included.'
              }
              onUnauthorized={onUnauthorized}
            />
            {pickNotice ? (
              <p className="field__hint" role="status">
                {pickNotice}
              </p>
            ) : null}
          </section>
        </div>

        <div className="tc-dialog__foot">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={saving} aria-busy={saving || undefined}>
            {saving ? <ButtonSpinner /> : null}
            {existing ? 'Save changes' : 'Add group'}
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
