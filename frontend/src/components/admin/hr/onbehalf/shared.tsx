'use client';

import { useCallback, useId } from 'react';
import { useAdminAccess } from '@/components/admin/useAdminSession';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { onBehalfApi, type CreatedVia } from '@/lib/hrPermission';
import type { EmployeeSearch } from '../leave/EmployeePicker';

/**
 * Pieces shared by the "raise it for an employee" dialogs — leave, corrections, HR
 * requests and permission — and by the queues that show what HR raised.
 *
 * Raising something for someone is not deciding it: it waits like any request, unless the
 * person raising it may also approve it and ticks "Approve now". Every control here is
 * shown only to an account that holds the permission behind it; the server checks again.
 */

/** Whether the signed-in account holds a permission. False until the session has answered. */
export function useHrCan(): (permission: string) => boolean {
  const access = useAdminAccess();
  return useCallback((permission: string) => access?.permissions.has(permission) ?? false, [access]);
}

/** The picker's source: approved employees, in name order, a page at a time. */
export const onBehalfSearch: EmployeeSearch = (query, signal) => onBehalfApi.employees(query, signal);

/** "Added by Asha", for a request HR raised for the employee; nothing for their own. */
export function AddedBy({ via, name }: { via: CreatedVia | undefined; name: string | null | undefined }) {
  if (via !== 'on_behalf') return null;
  return (
    <span className="hrl-added-by">
      <Icon name="users" size={13} />
      Added by {name || 'HR'}
    </span>
  );
}

/** A notice over a list: green when done, blue when it needs a second look. */
export type PanelNotice = { variant: 'success' | 'info'; text: string };

export function PanelNoticeAlert({ notice }: { notice: PanelNotice | null }) {
  if (!notice) return null;
  return <FormAlert variant={notice.variant}>{notice.text}</FormAlert>;
}

/**
 * What to say once something was raised for an employee.
 *
 * `approvalError` means it was raised but "approve now" did not go through: it is waiting
 * for a decision, and HR is told why.
 */
export function raisedNotice({
  what,
  employeeName,
  approved,
  approvalError,
  deduplicated,
  extra,
}: {
  /** "Earned Leave (02 Dec 2026)", "An attendance correction (21 Nov 2026)". */
  what: string;
  employeeName: string;
  approved: boolean;
  approvalError?: string | null;
  deduplicated: boolean;
  extra?: string;
}): PanelNotice {
  if (deduplicated) {
    return { variant: 'info', text: `${what} for ${employeeName} was already added. It is in the list below.` };
  }
  if (approvalError) {
    return {
      variant: 'info',
      text: `${what} for ${employeeName} is added, but it could not be approved now: ${approvalError} It is waiting for a decision.`,
    };
  }
  return {
    variant: 'success',
    text: `${what} for ${employeeName} is added${approved ? ' and approved' : ' and waiting for a decision'}.${
      extra ? ` ${extra}` : ''
    } ${employeeName} is told in the HR app.`,
  };
}

/** The "Approve now" tick box, with an optional note to the employee once ticked. */
export function ApproveNowField({
  checked,
  onCheckedChange,
  note,
  onNoteChange,
  disabled,
  label = 'Approve now',
  hint,
  noteLabel = 'Note to the employee (optional)',
  notePlaceholder,
}: {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  note: string;
  onNoteChange: (next: string) => void;
  disabled?: boolean;
  label?: string;
  /** What approving at once does, shown under the box. */
  hint: string;
  noteLabel?: string;
  notePlaceholder?: string;
}) {
  const uid = useId();
  return (
    <div className="hrl-approve-now">
      <div className="tc-choice">
        <label>
          <input
            type="checkbox"
            checked={checked}
            disabled={disabled}
            aria-describedby={`${uid}-hint`}
            onChange={(event) => onCheckedChange(event.target.checked)}
          />
          <span>{label}</span>
        </label>
      </div>
      <p className="field__hint" id={`${uid}-hint`} style={{ margin: 0 }}>
        {checked ? hint : 'Leave it unticked and it waits for a decision like any other request.'}
      </p>
      {checked ? (
        <div className="field">
          <label className="field__label" htmlFor={`${uid}-note`}>
            {noteLabel}
          </label>
          <textarea
            id={`${uid}-note`}
            className="textarea tc-textarea--short"
            maxLength={500}
            value={note}
            disabled={disabled}
            placeholder={notePlaceholder}
            onChange={(event) => onNoteChange(event.target.value)}
          />
          <p className="field__hint">Shown to the employee in the HR app. {500 - note.length} characters left.</p>
        </div>
      ) : null}
    </div>
  );
}

/** Every reason the server gave for refusing, as a list under the form. */
export function ProblemList({ problems }: { problems: string[] }) {
  if (problems.length === 0) return null;
  return (
    <ul className="field__error hrl-problems" role="alert">
      {problems.map((problem) => (
        <li key={problem}>{problem}</li>
      ))}
    </ul>
  );
}
