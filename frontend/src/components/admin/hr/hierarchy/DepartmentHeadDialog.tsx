'use client';

import { useState } from 'react';
import { ButtonSpinner } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { ApiError } from '@/lib/api';
import type { Department } from '@/lib/hr';
import type { HrEmployeeOption } from '@/lib/hrLeave';
import { hierarchyAdminApi } from '@/lib/hrWorkflow';
import { EmployeePicker, type EmployeeSearch } from '../leave/EmployeePicker';
import { HrDialog, writeFailure } from '../leave/shared';

/**
 * Names a department's head: the HR employee a workflow's "department head" sends the
 * department's requests to. They need an approved HR account.
 */
export function DepartmentHeadDialog({
  department,
  search,
  onClose,
  onSaved,
  onUnauthorized,
}: {
  department: Department;
  /** Where the employees come from; the directory when left out. */
  search?: EmployeeSearch;
  onClose: () => void;
  onSaved: (saved: Department, message: string) => void;
  onUnauthorized: () => void;
}) {
  const [chosen, setChosen] = useState<HrEmployeeOption | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);

  const submit = async () => {
    setError(null);
    if (!chosen) {
      setFieldError('Choose the head.');
      return;
    }
    setFieldError(null);
    setSaving(true);
    try {
      const saved = await hierarchyAdminApi.setDepartmentHead(department.id, chosen.id);
      onSaved(saved, `${chosen.name} is now head of ${department.name}.`);
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        'Only someone who may manage reporting lines can name a department head.',
        'The head could not be saved.',
      );
      if (message === null) return;
      if (caught instanceof ApiError && caught.fieldErrors.userId) setFieldError(caught.fieldErrors.userId);
      setError(message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <HrDialog
      title={department.headName ? `Change the head of ${department.name}` : `Set the head of ${department.name}`}
      eyebrow="Department head"
      sub={department.headName ? `Now: ${department.headName}` : 'Nobody is head yet.'}
      onClose={onClose}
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
          <EmployeePicker
            label="Head"
            value={chosen}
            onChange={setChosen}
            search={search}
            inline
            autoFocus
            disabled={saving}
            error={fieldError}
            hint="Workflows that ask the department head send this department’s requests to them. A head is never asked to approve their own requests."
            onUnauthorized={onUnauthorized}
          />
        </div>
        <div className="tc-dialog__foot">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={saving} aria-busy={saving || undefined}>
            {saving ? <ButtonSpinner /> : null}
            Save head
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
