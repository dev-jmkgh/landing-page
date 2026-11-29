'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useDialogs } from '@/components/admin/ConfirmDialog';
import { CellActions, CellStack, DataTable } from '@/components/admin/DataTable';
import { LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { FORM_FIELD_KIND_LABELS, hrRequestsApi, type FormField, type RequestType } from '@/lib/hrRequests';
import {
  workflowAdminApi,
  type FormConditionField,
  type NameLookup,
  type WorkflowDefinition,
  type WorkflowTypeOption,
} from '@/lib/hrWorkflow';
import { EmptyPanel, Tag, TableSkeleton } from '../../telecalling/shared';
import { readFailure, writeFailure } from '../leave/shared';
import { useHrCan } from '../onbehalf/shared';
import { isAbort } from '../people/shared';
import { RequestTypeDialog, requestTypeInput } from './RequestTypeDialog';
import { WorkflowEditor } from './WorkflowEditor';
import { StageWords } from './WorkflowsTab';
import { peopleNamedIn, useWorkflowRefs } from './shared';

/**
 * The kinds of request employees can raise: the built-in ones (a letter, a pay question…)
 * and HR's own (a salary advance, a laptop, travel). Each is listed in words — its form, who
 * approves it, what happens after — so the list reads as the company's request rules.
 *
 * HR makes a type with a few questions and, if it wants one, approval steps. The steps are an
 * ordinary approval workflow of kind `request:<type id>`, edited here ("Edit approval steps")
 * or on the Workflows tab. "Profile update" is listed but stays as it is.
 *
 * A short list, returned whole. Changing it needs `hrm.workflows.manage`.
 */

/** The facts about the employee a request type's workflow can test, beside its form answers. */
const REQUEST_CONDITION_FIELDS: WorkflowTypeOption['fields'] = ['department_id', 'employment_status', 'created_on_behalf'];

/** The form answers a workflow condition can test: numbers, choices and yes/no. */
function formConditionFields(fields: readonly FormField[]): FormConditionField[] {
  return fields.flatMap((field) =>
    field.kind === 'number' || field.kind === 'choice' || field.kind === 'yes_no'
      ? [{ field: `form.${field.key}` as const, label: field.label, kind: field.kind, options: field.options }]
      : [],
  );
}

/** "Amount (number, required)", "Reason (choice: Medical, Family, Other)". */
function fieldWords(field: FormField): string {
  const kind = FORM_FIELD_KIND_LABELS[field.kind].toLowerCase();
  const options = field.kind === 'choice' && field.options.length > 0 ? `: ${field.options.join(', ')}` : '';
  return `${field.label} (${kind}${options}${field.required ? ', required' : ''})`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

type StepsEditing = { option: WorkflowTypeOption; existing: WorkflowDefinition };

export function RequestTypesTab({
  onUnauthorized,
  onShowWorkflows,
}: {
  onUnauthorized: () => void;
  /** Switches to the Workflows tab, where every workflow of every kind is listed. */
  onShowWorkflows: () => void;
}) {
  const dialogs = useDialogs();
  const can = useHrCan();
  const canManage = can('hrm.workflows.manage');
  const {
    refs,
    error: refsError,
    reload: reloadRefs,
    rememberName,
    rememberPeople,
    lookup,
  } = useWorkflowRefs(onUnauthorized);

  const [items, setItems] = useState<RequestType[] | null>(null);
  /** Every workflow, for the approval steps in words. Null when they could not be read. */
  const [workflows, setWorkflows] = useState<WorkflowDefinition[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [editing, setEditing] = useState<RequestType | 'new' | null>(null);
  const [stepsEditing, setStepsEditing] = useState<StepsEditing | null>(null);
  const abort = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    setError(null);
    try {
      const [types, definitions] = await Promise.all([
        hrRequestsApi.listTypes(controller.signal),
        // The steps in words are a convenience: without them the list still works.
        workflowAdminApi.list(undefined, controller.signal).catch((caught: unknown) => {
          if (isAbort(caught)) throw caught;
          return null;
        }),
      ]);
      if (definitions) rememberPeople(peopleNamedIn(definitions));
      setItems(types);
      setWorkflows(definitions);
    } catch (caught) {
      if (isAbort(caught)) return;
      const message = readFailure(caught, onUnauthorized, 'Could not load the request types.');
      if (message !== null) setError(message);
    } finally {
      if (abort.current === controller) setLoading(false);
    }
  }, [onUnauthorized, rememberPeople]);

  useEffect(() => {
    void load();
    return () => abort.current?.abort();
  }, [load]);

  /** The workflow kind of a type, for the editor: the server's entry, with the form as it is now. */
  const optionFor = (type: RequestType): WorkflowTypeOption => {
    const fromServer = refs?.options.types.find((entry) => entry.code === type.workflowType);
    return {
      code: type.workflowType,
      label: type.name,
      fields: fromServer?.fields ?? REQUEST_CONDITION_FIELDS,
      formFields: formConditionFields(type.fields),
      defaultName: fromServer?.defaultName ?? type.name,
      requestTypeId: type.id,
      isActive: type.isActive,
    };
  };

  /** Opens the type's default workflow (its catch-all steps) in the workflow editor. */
  const editSteps = async (type: RequestType) => {
    if (!refs) {
      setError('Still loading what the approval steps refer to. Try again in a moment.');
      return;
    }
    setBusyId(type.id);
    setError(null);
    setNotice(null);
    try {
      const definitions = await workflowAdminApi.list(type.workflowType);
      rememberPeople(peopleNamedIn(definitions));
      const target = definitions.find((definition) => definition.isDefault) ?? definitions[0];
      if (!target) {
        setError(`“${type.name}” has no approval steps yet. Refresh, then try again.`);
        return;
      }
      setStepsEditing({ option: optionFor(type), existing: target });
    } catch (caught) {
      const message = readFailure(caught, onUnauthorized, 'The approval steps could not be loaded.');
      if (message !== null) setError(message);
    } finally {
      setBusyId(null);
    }
  };

  const handleSaved = async (saved: RequestType, before: RequestType | null) => {
    setEditing(null);
    setNotice(
      before
        ? `“${saved.name}” is saved.${saved.isActive ? '' : ' It is switched off: employees do not see it.'}`
        : `“${saved.name}” is added.${
            saved.isActive ? ' Employees can raise it now.' : ' It is switched off, so employees do not see it yet.'
          }`,
    );
    void load();
    // The workflow builder lists the types that need approval: it may have gained one.
    reloadRefs();

    if (saved.needsApproval && !before) {
      const edit = await dialogs.confirm({
        title: `“${saved.name}” needs approval first`,
        message:
          'Its first approval step is the employee’s reporting manager, or HR when there is no manager.\n\n' +
          'You can change who approves it and add more steps now, or later from this list or the Workflows tab.',
        confirmLabel: 'Edit approval steps',
        cancelLabel: 'Later',
      });
      if (edit) void editSteps(saved);
    } else if (saved.needsApproval && before && !before.needsApproval) {
      const edit = await dialogs.confirm({
        title: `“${saved.name}” now needs approval first`,
        message: 'Check who approves it before employees raise one.',
        confirmLabel: 'Edit approval steps',
        cancelLabel: 'Later',
      });
      if (edit) void editSteps(saved);
    }
  };

  const remove = async (type: RequestType) => {
    setError(null);
    setNotice(null);

    if (type.requestCount > 0) {
      // Its requests still name it: it is switched off instead, never deleted.
      const switchOff = await dialogs.confirm({
        title: `“${type.name}” cannot be deleted`,
        message: `${plural(type.requestCount, 'request has', 'requests have')} been raised with it, and they keep it as their type. Switch it off instead: employees stop seeing it, and nothing already raised changes.`,
        confirmLabel: 'Switch it off',
        cancelLabel: 'Keep it on',
      });
      if (!switchOff) return;
      setBusyId(type.id);
      try {
        const saved = await hrRequestsApi.updateType(type.id, requestTypeInput(type, { isActive: false }));
        setNotice(`“${saved.name}” is switched off. Employees no longer see it.`);
        void load();
        reloadRefs();
      } catch (caught) {
        const message = writeFailure(
          caught,
          onUnauthorized,
          'Only someone who may edit approval workflows can switch a request type off.',
          'The request type could not be switched off.',
        );
        if (message !== null) setError(message);
      } finally {
        setBusyId(null);
      }
      return;
    }

    const confirmed = await dialogs.confirm({
      title: `Delete “${type.name}”?`,
      message: type.needsApproval
        ? 'No requests have been raised with it. Its approval steps are deleted with it.'
        : 'No requests have been raised with it.',
      confirmLabel: 'Delete request type',
      danger: true,
    });
    if (!confirmed) return;
    setBusyId(type.id);
    try {
      await hrRequestsApi.removeType(type.id);
      setNotice(`“${type.name}” is deleted.`);
      void load();
      reloadRefs();
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        'Only someone who may edit approval workflows can delete a request type.',
        'The request type could not be deleted.',
      );
      if (message !== null) setError(message);
      // Somebody raised one meanwhile: the count on screen is out of date.
      if (caught instanceof ApiError && caught.status === 409) void load();
    } finally {
      setBusyId(null);
    }
  };

  /** A type's workflows, custom ones first by priority, then its default. */
  const workflowsOf = (type: RequestType): WorkflowDefinition[] =>
    (workflows ?? []).filter((definition) => definition.workflowType === type.workflowType);

  return (
    <>
      <div className="admin-toolbar">
        <p className="hrl-toolbar-text">
          What employees can ask HR for. Give a kind of request a few questions, and decide whether it goes straight
          to HR or needs approval first. Built-in kinds can be renamed or switched off, but not deleted.
        </p>
        <div className="admin-filters">
          <button type="button" className="btn btn--outline" onClick={() => void load()}>
            <Icon name="refresh" size={16} />
            Refresh
          </button>
          {canManage ? (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setNotice(null);
                setEditing('new');
              }}
            >
              <Icon name="add" size={16} />
              New request type
            </button>
          ) : null}
        </div>
      </div>

      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      {refsError ? <FormAlert variant="error">{refsError}</FormAlert> : null}
      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}

      {items === null ? (
        loading ? (
          <TableSkeleton rows={6} />
        ) : null
      ) : (
        <LoadingOverlay busy={loading}>
          {items.length === 0 ? (
            <EmptyPanel
              title="No request types"
              message="Add the kinds of request employees can raise — an advance, a laptop, travel."
              actionLabel={canManage ? 'New request type' : undefined}
              onAction={canManage ? () => setEditing('new') : undefined}
            />
          ) : (
            <DataTable
              rows={items}
              rowKey={(row) => row.id}
              rowBusy={(row) => busyId === row.id}
              rowTone={(row) => (row.isActive ? undefined : 'warn')}
              minWidth="70rem"
              caption="Request types, with their form, their approval and how many requests each has"
              onRowDoubleClick={canManage ? (row) => (row.isEditable ? setEditing(row) : undefined) : undefined}
              rowTitle={canManage ? (row) => (row.isEditable ? 'Double-click to edit' : '') : undefined}
              columns={[
                {
                  key: 'type',
                  header: 'Request type',
                  render: (row) => (
                    <CellStack primary={row.name} secondary={row.description ?? undefined}>
                      {row.isActive ? <Tag tone="good">On</Tag> : <Tag>Off</Tag>}
                      {row.isSystem ? <Tag tone="progress">Built-in</Tag> : null}
                      {row.isEditable ? null : (
                        <span className="tc-muted">Raised from the employee’s profile; it stays as it is.</span>
                      )}
                    </CellStack>
                  ),
                },
                {
                  key: 'form',
                  header: 'Form',
                  width: '15rem',
                  render: (row) =>
                    !row.isEditable ? (
                      <span className="tc-muted">The details to change</span>
                    ) : row.fields.length === 0 ? (
                      <span className="tc-muted">No questions: a subject and the details</span>
                    ) : (
                      <ul className="hrw-words">
                        {row.fields.map((field) => (
                          <li key={field.key}>{fieldWords(field)}</li>
                        ))}
                      </ul>
                    ),
                },
                {
                  key: 'approval',
                  header: 'Approval',
                  width: '19rem',
                  render: (row) => (
                    <ApprovalWords
                      type={row}
                      workflows={workflows === null ? null : workflowsOf(row)}
                      names={lookup}
                      onShowWorkflows={onShowWorkflows}
                    />
                  ),
                },
                {
                  key: 'requests',
                  header: 'Requests',
                  align: 'end',
                  width: '6.5rem',
                  nowrap: true,
                  render: (row) => (row.requestCount > 0 ? row.requestCount : <span className="tc-muted">None</span>),
                },
                {
                  key: 'actions',
                  header: <span className="sr-only">Actions</span>,
                  align: 'end',
                  width: '11rem',
                  render: (row) =>
                    canManage && row.isEditable ? (
                      <CellActions>
                        <button
                          type="button"
                          className="btn btn--outline btn--sm"
                          disabled={busyId === row.id}
                          onClick={() => {
                            setNotice(null);
                            setEditing(row);
                          }}
                          aria-label={`Edit ${row.name}`}
                        >
                          Edit
                        </button>
                        {row.needsApproval ? (
                          <button
                            type="button"
                            className="btn btn--outline btn--sm"
                            disabled={busyId === row.id || refs === null}
                            onClick={() => void editSteps(row)}
                            aria-label={`Edit the approval steps of ${row.name}`}
                          >
                            Edit approval steps
                          </button>
                        ) : null}
                        {!row.isSystem && (row.requestCount === 0 || row.isActive) ? (
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            disabled={busyId === row.id}
                            onClick={() => void remove(row)}
                            aria-label={`Delete ${row.name}`}
                          >
                            Delete
                          </button>
                        ) : null}
                      </CellActions>
                    ) : null,
                },
              ]}
            />
          )}
        </LoadingOverlay>
      )}

      {editing ? (
        <RequestTypeDialog
          key={editing === 'new' ? 'new' : editing.id}
          existing={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(saved, before) => void handleSaved(saved, before)}
          onUnauthorized={onUnauthorized}
        />
      ) : null}

      {stepsEditing && refs ? (
        <WorkflowEditor
          key={`${stepsEditing.option.code}-${stepsEditing.existing.id}`}
          type={stepsEditing.option}
          existing={stepsEditing.existing}
          refs={refs}
          names={lookup}
          onPersonNamed={rememberName}
          onClose={() => setStepsEditing(null)}
          onSaved={(_saved, message) => {
            setStepsEditing(null);
            setNotice(message);
            void load();
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </>
  );
}

/** Who approves a type, in words: straight to HR, or its steps — and what happens after. */
function ApprovalWords({
  type,
  workflows,
  names,
  onShowWorkflows,
}: {
  type: RequestType;
  /** The type's workflows; null when they could not be read. */
  workflows: WorkflowDefinition[] | null;
  names: NameLookup;
  onShowWorkflows: () => void;
}) {
  if (!type.needsApproval) return <span>Straight to HR</span>;

  const fallback = workflows?.find((definition) => definition.isDefault) ?? null;
  const others = (workflows ?? []).filter((definition) => !definition.isDefault && definition.isActive).length;

  return (
    <div className="hrq-approval">
      {fallback ? (
        <StageWords stages={fallback.stages} names={names} />
      ) : (
        <span>Approval steps — see Workflows</span>
      )}
      {others > 0 ? (
        <button type="button" className="tc-text-button hrq-approval__more" onClick={onShowWorkflows}>
          {plural(others, 'other workflow applies', 'other workflows apply')} to some requests — see Workflows
        </button>
      ) : !fallback ? (
        <button type="button" className="tc-text-button hrq-approval__more" onClick={onShowWorkflows}>
          Open Workflows
        </button>
      ) : null}
      <span className="tc-muted">
        {type.afterApproval === 'hr' ? 'Then HR handles it.' : 'Done once approved.'}
      </span>
    </div>
  );
}
