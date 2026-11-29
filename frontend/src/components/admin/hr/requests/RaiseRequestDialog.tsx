'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import { ButtonSpinner, Loader } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import type { HrEmployeeOption } from '@/lib/hrLeave';
import { newClientKey } from '@/lib/hrPermission';
import { hrRequestsApi, type HrRequest, type RequestType } from '@/lib/hrRequests';
import { EmployeePicker } from '../leave/EmployeePicker';
import { HrDialog, isAbort, readFailure, writeFailure } from '../leave/shared';
import { onBehalfSearch, type PanelNotice } from '../onbehalf/shared';
import { RequestFormFields, buildAnswers, type AnswerDrafts } from './RequestForm';

/**
 * HR raising a request FOR an employee — a letter they asked for at the desk, a pay
 * question they rang about, an advance they asked for.
 *
 * It is theirs: it shows in their HR app, they can reply to it and cancel it, and it records
 * who raised it. It is one of the request types, with that type's form; a type with approval
 * steps starts waiting for them, like one the employee raised. Never a profile update — HR
 * changes somebody's details on their record.
 */

const SUBJECT_MAX = 160;
const DETAILS_MAX = 2000;

type Errors = Record<string, string | undefined>;

export function RaiseRequestDialog({
  onClose,
  onRaised,
  onUnauthorized,
}: {
  onClose: () => void;
  onRaised: (request: HrRequest, notice: PanelNotice) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const [clientKey] = useState(newClientKey);

  const [types, setTypes] = useState<RequestType[] | null>(null);
  const [typesError, setTypesError] = useState<string | null>(null);
  const [typesVersion, setTypesVersion] = useState(0);

  const [employee, setEmployee] = useState<HrEmployeeOption | null>(null);
  const [typeId, setTypeId] = useState<number | null>(null);
  const [answers, setAnswers] = useState<AnswerDrafts>({});
  const [subject, setSubject] = useState('');
  const [details, setDetails] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Errors>({});

  useEffect(() => {
    const controller = new AbortController();
    setTypesError(null);
    hrRequestsApi
      .listTypes(controller.signal)
      // What can be raised: the types that are on, and never "Profile update".
      .then((items) => setTypes(items.filter((type) => type.isActive && type.isEditable)))
      .catch((caught: unknown) => {
        if (isAbort(caught)) return;
        setTypesError(readFailure(caught, onUnauthorized, 'The request types could not be loaded.'));
      });
    return () => controller.abort();
  }, [onUnauthorized, typesVersion]);

  const type = types?.find((entry) => entry.id === typeId) ?? null;
  const subjectRequired = type !== null && type.fields.length === 0;

  const clearField = useCallback((key: string) => setFieldErrors((errors) => ({ ...errors, [key]: undefined })), []);

  const submit = async () => {
    const errors: Errors = {};
    const cleanSubject = subject.replace(/\s+/g, ' ').trim();
    const cleanDetails = details.trim();
    if (!employee) errors.userId = 'Choose who the request is for.';
    if (!type) errors.requestTypeId = 'Choose what the request is about.';
    if (subjectRequired && cleanSubject.length < 3) errors.subject = 'Add a short subject (at least 3 characters).';
    else if (cleanSubject.length > 0 && cleanSubject.length < 3) errors.subject = 'Make the subject at least 3 characters, or leave it empty.';
    else if (cleanSubject.length > SUBJECT_MAX) errors.subject = `Keep the subject to ${SUBJECT_MAX} characters or fewer.`;
    if (cleanDetails.length > DETAILS_MAX) errors.details = `Keep the details to ${DETAILS_MAX} characters or fewer.`;
    const built = type ? buildAnswers(type.fields, answers) : { answers: {}, errors: {} };
    Object.assign(errors, built.errors);

    if (Object.keys(errors).length > 0 || !employee || !type) {
      setFieldErrors(errors);
      setError('Check the highlighted fields.');
      return;
    }

    setSubmitting(true);
    setError(null);
    setFieldErrors({});

    try {
      const result = await hrRequestsApi.createForEmployee({
        userId: employee.id,
        requestTypeId: type.id,
        subject: cleanSubject || null,
        details: cleanDetails || null,
        answers: built.answers,
        clientKey,
      });
      const request = result.request;
      onRaised(request, {
        variant: result.deduplicated ? 'info' : 'success',
        text: result.deduplicated
          ? `“${request.subject}” for ${request.employeeName} was already raised. It is in the list below.`
          : request.status === 'pending'
            ? `“${request.subject}” is raised for ${request.employeeName} (request #${request.id}) and now waits for approval. ${request.employeeName} is told in the HR app and can follow it there.`
            : `“${request.subject}” is raised for ${request.employeeName} (request #${request.id}). ${request.employeeName} is told in the HR app and can reply to it there.`,
      });
    } catch (caught) {
      const message = writeFailure(
        caught,
        onUnauthorized,
        'You cannot raise requests for employees.',
        'The request could not be raised.',
      );
      if (message === null) return;
      if (caught instanceof ApiError) setFieldErrors(caught.fieldErrors);
      setError(message);
    } finally {
      setSubmitting(false);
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
      title="Raise a request for an employee"
      eyebrow="HR requests"
      sub="It is theirs: it shows in their HR app, they can reply to it, and it records that you raised it."
      onClose={onClose}
      wide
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
            label="Employee"
            value={employee}
            onChange={(next) => {
              setEmployee(next);
              clearField('userId');
            }}
            onUnauthorized={onUnauthorized}
            error={fieldErrors.userId ?? null}
            disabled={submitting}
            search={onBehalfSearch}
            browse
            inline
            autoFocus
          />

          {employee ? (
            <>
              <div className={`field${fieldErrors.requestTypeId ? ' field--invalid' : ''}`}>
                <label className="field__label" htmlFor={id('type')}>
                  What it is about
                  <span className="field__required" aria-hidden="true">
                    *
                  </span>
                </label>
                {typesError ? (
                  <div className="mhr-load-error">
                    <FormAlert variant="error">{typesError}</FormAlert>
                    <button
                      type="button"
                      className="btn btn--outline btn--sm"
                      onClick={() => setTypesVersion((value) => value + 1)}
                    >
                      <Icon name="refresh" size={15} />
                      Try again
                    </button>
                  </div>
                ) : types === null ? (
                  <Loader inline size="sm" label="Loading the request types…" />
                ) : (
                  <select
                    id={id('type')}
                    className="select"
                    value={typeId ?? ''}
                    disabled={submitting}
                    aria-invalid={fieldErrors.requestTypeId ? true : undefined}
                    aria-describedby={fieldErrors.requestTypeId ? id('requestTypeId-error') : id('type-hint')}
                    onChange={(event) => {
                      setTypeId(event.target.value ? Number(event.target.value) : null);
                      setAnswers({});
                      setFieldErrors({});
                      setError(null);
                    }}
                  >
                    <option value="">Choose…</option>
                    {types.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.name}
                      </option>
                    ))}
                  </select>
                )}
                {fieldErrors.requestTypeId ? (
                  errorLine('requestTypeId')
                ) : (
                  <p className="field__hint" id={id('type-hint')}>
                    {type?.description ?? 'To change their details, edit their record under Employees instead.'}
                  </p>
                )}
              </div>

              {type?.needsApproval ? (
                <FormAlert variant="info">
                  It needs approval first.{' '}
                  {type.afterApproval === 'hr' ? 'Once approved, it comes to HR.' : 'Once approved, it is done.'}{' '}
                  {employee.name} can follow it in the HR app.
                </FormAlert>
              ) : null}

              {type ? (
                <RequestFormFields
                  fields={type.fields}
                  values={answers}
                  onChange={(key, value) => {
                    setAnswers((current) => ({ ...current, [key]: value }));
                    clearField(`answers.${key}`);
                  }}
                  errors={fieldErrors}
                  disabled={submitting}
                  idPrefix={uid}
                />
              ) : null}

              {type ? (
                <>
                  <div className={`field${fieldErrors.subject ? ' field--invalid' : ''}`}>
                    <label className="field__label" htmlFor={id('subject')}>
                      Subject
                      {subjectRequired ? (
                        <span className="field__required" aria-hidden="true">
                          *
                        </span>
                      ) : (
                        <span className="hrq-form__optional"> (optional)</span>
                      )}
                    </label>
                    <input
                      id={id('subject')}
                      className="input"
                      maxLength={SUBJECT_MAX}
                      value={subject}
                      disabled={submitting}
                      placeholder={subjectRequired ? 'e.g. Salary certificate for a bank loan' : type.name}
                      aria-invalid={fieldErrors.subject ? true : undefined}
                      onChange={(event) => {
                        setSubject(event.target.value);
                        clearField('subject');
                      }}
                    />
                    {fieldErrors.subject
                      ? errorLine('subject')
                      : subjectRequired
                        ? null
                        : (
                            <p className="field__hint">Left empty, the request is called “{type.name}”.</p>
                          )}
                  </div>

                  <div className={`field${fieldErrors.details ? ' field--invalid' : ''}`}>
                    <label className="field__label" htmlFor={id('details')}>
                      Details (optional)
                    </label>
                    <textarea
                      id={id('details')}
                      className="textarea"
                      rows={4}
                      maxLength={DETAILS_MAX}
                      value={details}
                      disabled={submitting}
                      placeholder="What they asked for, and anything HR needs to know."
                      aria-invalid={fieldErrors.details ? true : undefined}
                      onChange={(event) => {
                        setDetails(event.target.value);
                        clearField('details');
                      }}
                    />
                    {fieldErrors.details ? (
                      errorLine('details')
                    ) : (
                      <p className="field__hint">
                        {employee.name} sees this in the HR app. {DETAILS_MAX - details.length} characters left.
                      </p>
                    )}
                  </div>
                </>
              ) : null}
            </>
          ) : (
            <p className="tc-dialog__note">Choose the employee first. Only approved accounts are listed.</p>
          )}
        </div>

        <div className="tc-dialog__foot">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn--primary"
            disabled={submitting || !employee || !type}
            aria-busy={submitting || undefined}
          >
            {submitting ? <ButtonSpinner /> : null}
            Raise request
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
