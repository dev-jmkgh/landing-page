'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ButtonSpinner, Loader } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { ApiError } from '@/lib/api';
import {
  PROFILE_FIELDS,
  PROFILE_FIELD_LABELS,
  REQUEST_CATEGORY_META,
  selfServiceApi,
  type CreateRequestBody,
  type HrRequest,
  type MyProfile,
  type ProfileUpdateField,
  type ProfileUpdatePayload,
} from '@/lib/selfService';
import { RequestFormFields, buildAnswers, type AnswerDrafts } from '../hr/requests/RequestForm';
import { HrDialog, LoadError, isAbort, readFailure, useAttemptKey, useLoad } from './shared';

/**
 * Raising an HR request: what it is about, its form (each kind HR has set up asks its own few
 * questions), a subject when the kind has no form, and the details.
 *
 * "Update my details" is offered first, as before: it shows the person's details as HR has
 * them, and only what is changed is sent. The other choices are the request types HR has
 * switched on; a type that is approved first says so before it is sent.
 */

const SUBJECT_MAX = 160;
const DETAILS_MAX = 2000;
const PROFILE_SUBJECT = 'Update my details';

type Draft = Record<ProfileUpdateField, string>;

/** "Update my details", or one of the request types by id. */
type Choice = 'profile' | number;

function draftFrom(profile: MyProfile): Draft {
  return {
    phone: profile.phone ?? '',
    address: profile.address ?? '',
    emergencyContactName: profile.emergencyContactName ?? '',
    emergencyContactPhone: profile.emergencyContactPhone ?? '',
    dateOfBirth: profile.dateOfBirth ?? '',
  };
}

export function NewRequestDialog({
  onClose,
  onCreated,
  onUnauthorized,
}: {
  onClose: () => void;
  onCreated: (request: HrRequest, deduplicated: boolean) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const firstField = useRef<HTMLInputElement | null>(null);
  const attempt = useAttemptKey();

  const typesLoader = useCallback((signal: AbortSignal) => selfServiceApi.requests.types(signal), []);
  const types = useLoad(typesLoader, onUnauthorized, 'What you can ask for could not be loaded.');

  const [choice, setChoice] = useState<Choice | null>(null);
  const [answers, setAnswers] = useState<AnswerDrafts>({});
  const [subject, setSubject] = useState('');
  const [details, setDetails] = useState('');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const isProfile = choice === 'profile';
  const type = typeof choice === 'number' ? (types.data?.find((entry) => entry.id === choice) ?? null) : null;
  const subjectRequired = isProfile || (type !== null && type.fields.length === 0);

  /* -------------------------------------------- the person's own details */

  const [profile, setProfile] = useState<Draft | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);

  useEffect(() => {
    if (!isProfile || profile) return undefined;
    const controller = new AbortController();
    selfServiceApi
      .me(controller.signal)
      .then((me) => {
        const current = draftFrom(me);
        setProfile(current);
        setDraft(current);
      })
      .catch((caught: unknown) => {
        if (isAbort(caught)) return;
        setProfileError(readFailure(caught, onUnauthorized, 'Your details could not be loaded.'));
      });
    return () => controller.abort();
  }, [isProfile, profile, onUnauthorized]);

  const choose = (next: Choice) => {
    setChoice(next);
    setAnswers({});
    setErrors({});
    setError(null);
    // The suggested subject follows the choice, but never replaces one typed in.
    if (next === 'profile' && !subject.trim()) setSubject(PROFILE_SUBJECT);
    if (next !== 'profile' && subject === PROFILE_SUBJECT) setSubject('');
  };

  /** Only the details that differ from HR's record; a cleared one asks HR to remove it. */
  const changedPayload = (): ProfileUpdatePayload => {
    const payload: ProfileUpdatePayload = {};
    if (!profile || !draft) return payload;
    for (const field of PROFILE_FIELDS) {
      const value = draft[field].trim();
      if (value === profile[field].trim()) continue;
      if (field === 'dateOfBirth') {
        if (value) payload.dateOfBirth = value;
      } else {
        payload[field] = value ? value : null;
      }
    }
    return payload;
  };

  /* ------------------------------------------------------------- submit */

  const submit = async () => {
    const found: Record<string, string> = {};
    const cleanSubject = subject.replace(/\s+/g, ' ').trim();
    const cleanDetails = details.trim();
    if (choice === null || (!isProfile && !type)) found.requestTypeId = 'Choose what the request is about.';
    if (subjectRequired && cleanSubject.length < 3) found.subject = 'Add a short subject (at least 3 characters).';
    else if (cleanSubject.length > 0 && cleanSubject.length < 3) {
      found.subject = 'Make the subject at least 3 characters, or leave it empty.';
    }

    let payload: ProfileUpdatePayload | undefined;
    if (isProfile) {
      if (!draft) {
        found.payload = 'Your details are still loading.';
      } else {
        if (profile?.dateOfBirth && !draft.dateOfBirth.trim()) {
          found['payload.dateOfBirth'] = 'A date of birth can be corrected but not removed.';
        }
        payload = changedPayload();
        if (Object.keys(payload).length === 0) found.payload = 'Change at least one detail.';
      }
    }
    const built = type ? buildAnswers(type.fields, answers) : null;
    if (built) Object.assign(found, built.errors);

    if (Object.keys(found).length > 0 || choice === null) {
      setErrors(found);
      setError(null);
      return;
    }

    const body: Omit<CreateRequestBody, 'clientKey'> = isProfile
      ? {
          category: 'profile_update',
          subject: cleanSubject,
          details: cleanDetails ? cleanDetails : null,
          ...(payload ? { payload } : {}),
        }
      : {
          requestTypeId: type!.id,
          subject: cleanSubject ? cleanSubject : null,
          details: cleanDetails ? cleanDetails : null,
          answers: built?.answers ?? {},
        };

    setBusy(true);
    setError(null);
    setErrors({});
    try {
      const result = await selfServiceApi.requests.create({ ...body, clientKey: attempt.keyFor(body) });
      attempt.done();
      onCreated(result.request, result.deduplicated);
    } catch (caught) {
      if (caught instanceof ApiError) setErrors(caught.fieldErrors);
      const message = readFailure(caught, onUnauthorized, 'That could not be sent. Please try again.');
      if (message !== null) setError(message);
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (key: string) =>
    errors[key] ? (
      <p className="field__error" role="alert">
        {errors[key]}
      </p>
    ) : null;

  const profileMeta = REQUEST_CATEGORY_META.profile_update;

  return (
    <HrDialog
      title="New HR request"
      eyebrow="Requests"
      sub="HR answers here, and you are told in the HR app."
      onClose={onClose}
      initialFocus={firstField}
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

          <fieldset className="mhr-choices">
            <legend className="field__label">
              What is it about?
              <span className="field__required" aria-hidden="true">
                *
              </span>
            </legend>
            <label className="mhr-choice" data-checked={isProfile ? 'true' : undefined}>
              <input
                ref={firstField}
                type="radio"
                name={id('choice')}
                value="profile"
                checked={isProfile}
                disabled={busy}
                onChange={() => choose('profile')}
              />
              <span className="mhr-choice__text">
                <span className="mhr-choice__title">{profileMeta.title}</span>
                <span className="mhr-choice__desc">{profileMeta.description}</span>
              </span>
            </label>
            {(types.data ?? []).map((option) => (
              <label key={option.id} className="mhr-choice" data-checked={choice === option.id ? 'true' : undefined}>
                <input
                  type="radio"
                  name={id('choice')}
                  value={String(option.id)}
                  checked={choice === option.id}
                  disabled={busy}
                  onChange={() => choose(option.id)}
                />
                <span className="mhr-choice__text">
                  <span className="mhr-choice__title">{option.name}</span>
                  {option.description ? <span className="mhr-choice__desc">{option.description}</span> : null}
                  {option.needsApproval ? <span className="mhr-choice__desc">It needs approval first.</span> : null}
                </span>
              </label>
            ))}
            {types.data === null ? (
              types.error ? (
                <div className="hrq-form__wide">
                  <LoadError message={types.error} onRetry={types.reload} />
                </div>
              ) : types.loading ? (
                <Loader inline size="sm" label="Loading what you can ask for…" />
              ) : null
            ) : null}
            {fieldError('requestTypeId') ?? fieldError('category')}
          </fieldset>

          {type?.needsApproval ? (
            <FormAlert variant="info">
              It needs approval first.{' '}
              {type.afterApproval === 'hr'
                ? 'Once approved, it comes to HR, who answer here.'
                : 'Once approved, it is done.'}{' '}
              You can follow it on the request.
            </FormAlert>
          ) : null}

          {choice !== null && (isProfile || type) ? (
            <>
              {type ? (
                <RequestFormFields
                  fields={type.fields}
                  values={answers}
                  onChange={(key, value) => {
                    setAnswers((current) => ({ ...current, [key]: value }));
                    setErrors((current) => ({ ...current, [`answers.${key}`]: undefined }));
                  }}
                  errors={errors}
                  disabled={busy}
                  idPrefix={uid}
                />
              ) : null}

              <div className={`field${errors.subject ? ' field--invalid' : ''}`}>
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
                  value={subject}
                  maxLength={SUBJECT_MAX}
                  disabled={busy}
                  placeholder={!subjectRequired && type ? type.name : undefined}
                  aria-invalid={errors.subject ? true : undefined}
                  onChange={(event) => {
                    setSubject(event.target.value);
                    setErrors((current) => ({ ...current, subject: undefined }));
                  }}
                />
                {errors.subject ? (
                  fieldError('subject')
                ) : !subjectRequired && type ? (
                  <p className="field__hint">Left empty, your request is called “{type.name}”.</p>
                ) : null}
              </div>

              {isProfile ? (
                <section className="tc-dialog__section" aria-labelledby={id('details-title')}>
                  <h3 className="tc-dialog__section-title" id={id('details-title')}>
                    Your details
                  </h3>
                  <p className="tc-dialog__note">
                    Change what is wrong and leave the rest. HR checks the change before it is made.
                  </p>
                  {profileError ? (
                    <p className="field__error">{profileError}</p>
                  ) : draft === null ? (
                    <Loader inline size="sm" label="Loading your details…" />
                  ) : (
                    <div className="tc-form__grid">
                      {PROFILE_FIELDS.map((field) => {
                        const key = `payload.${field}`;
                        return (
                          <div key={field} className={`field${errors[key] ? ' field--invalid' : ''}`}>
                            <label className="field__label" htmlFor={id(field)}>
                              {PROFILE_FIELD_LABELS[field]}
                            </label>
                            {field === 'address' ? (
                              <textarea
                                id={id(field)}
                                className="textarea tc-textarea--short"
                                maxLength={400}
                                value={draft[field]}
                                disabled={busy}
                                onChange={(event) => {
                                  setDraft({ ...draft, [field]: event.target.value });
                                  setErrors((current) => ({ ...current, [key]: undefined, payload: undefined }));
                                }}
                              />
                            ) : (
                              <input
                                id={id(field)}
                                className="input"
                                type={field === 'dateOfBirth' ? 'date' : field.toLowerCase().includes('phone') ? 'tel' : 'text'}
                                maxLength={field === 'emergencyContactName' ? 120 : undefined}
                                value={draft[field]}
                                disabled={busy}
                                onChange={(event) => {
                                  setDraft({ ...draft, [field]: event.target.value });
                                  setErrors((current) => ({ ...current, [key]: undefined, payload: undefined }));
                                }}
                              />
                            )}
                            {fieldError(key)}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {fieldError('payload')}
                </section>
              ) : null}

              <div className={`field${errors.details ? ' field--invalid' : ''}`}>
                <label className="field__label" htmlFor={id('details')}>
                  {isProfile ? 'Anything HR should know (optional)' : 'Details (optional)'}
                </label>
                <textarea
                  id={id('details')}
                  className="textarea"
                  rows={4}
                  maxLength={DETAILS_MAX}
                  value={details}
                  disabled={busy}
                  placeholder={isProfile ? undefined : 'What do you need, and by when?'}
                  aria-invalid={errors.details ? true : undefined}
                  onChange={(event) => {
                    setDetails(event.target.value);
                    setErrors((current) => ({ ...current, details: undefined }));
                  }}
                />
                {errors.details ? (
                  fieldError('details')
                ) : (
                  <p className="field__hint">{DETAILS_MAX - details.length} characters left.</p>
                )}
              </div>
            </>
          ) : null}
        </div>

        <div className="tc-dialog__foot">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn--primary"
            disabled={busy || choice === null || (!isProfile && !type)}
            aria-busy={busy || undefined}
          >
            {busy ? <ButtonSpinner /> : null}
            Send request
          </button>
        </div>
      </form>
    </HrDialog>
  );
}
