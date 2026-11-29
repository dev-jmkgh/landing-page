'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { FormAlert, SubmitButton, TextField } from '@/components/forms/Fields';
import { ApiError, api } from '@/lib/api';
import { BASE_PATH, assetPath } from '@/lib/paths';
import { validateEmail } from '@/lib/validation';

/**
 * Forgotten password, in two steps: an email address, then the 6-digit code that was
 * emailed and a new password.
 *
 * The password is the person's JMK account's, so the new one works on this website and
 * in both phone apps, and every device is signed out. The first step answers the same
 * whether or not the address has an account, so this page cannot be used to find out.
 */

const RESEND_SECONDS = 60;
const MIN_PASSWORD = 12;

export function AdminForgotPassword() {
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [sentMessage, setSentMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [wait, setWait] = useState(0);

  // The sign-in form passes the address it had, so it need not be typed twice.
  useEffect(() => {
    const given = new URLSearchParams(window.location.search).get('email');
    if (given) setEmail(given);
  }, []);

  useEffect(() => {
    if (wait <= 0) return;
    const timer = window.setTimeout(() => setWait((value) => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [wait]);

  // A refusal tied to a field shows under it (a wrong code under the code); anything else —
  // too many attempts, no connection — above the form.
  const failure = (error: unknown, fallback: string) => {
    if (error instanceof ApiError) {
      const fields = error.fieldErrors ?? {};
      setErrors(fields);
      setFormError(Object.keys(fields).length > 0 ? null : error.message);
    } else {
      setFormError(fallback);
    }
  };

  async function sendCode(event?: React.FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    setFormError(null);
    const emailError = validateEmail(email) ?? undefined;
    setErrors({ email: emailError });
    if (emailError) return;

    setPending(true);
    try {
      const result = await api.forgotPassword(email.trim().toLowerCase());
      setSentMessage(result.message);
      setStep('code');
      setWait(RESEND_SECONDS);
    } catch (error) {
      failure(error, 'Could not send the code. Please try again.');
    } finally {
      setPending(false);
    }
  }

  async function reset(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);

    const next: Record<string, string | undefined> = {};
    if (!/^\d{6}$/.test(code.trim())) next.code = 'Enter the 6-digit code from the email.';
    if (password.length < MIN_PASSWORD) next.password = `Use at least ${MIN_PASSWORD} characters.`;
    if (confirm !== password) next.confirm = 'The passwords do not match.';
    setErrors(next);
    if (Object.values(next).some(Boolean)) return;

    setPending(true);
    try {
      await api.resetPassword(email.trim().toLowerCase(), code.trim(), password);
      window.location.replace(`${BASE_PATH}/admin/login/?reason=reset`);
    } catch (error) {
      failure(error, 'Could not change the password. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="admin-login">
      <div className="admin-login__card">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          className="admin-login__logo"
          src={assetPath('/images/brand/logo.png')}
          alt="JMK Global Holdings"
          width={508}
          height={160}
          decoding="async"
        />

        <h1 className="admin-login__title">Reset your password</h1>

        {step === 'email' ? (
          <>
            <p className="admin-login__lede">
              Enter the email address of your JMK account. We will email you a 6-digit code.
            </p>
            <form className="form" onSubmit={(event) => void sendCode(event)} noValidate>
              {formError ? <FormAlert variant="error">{formError}</FormAlert> : null}
              <TextField
                label="Email"
                name="resetEmail"
                type="email"
                value={email}
                onChange={setEmail}
                error={errors.email}
                required
                autoComplete="username"
              />
              <SubmitButton pending={pending} pendingLabel="Sending…">
                Send code
              </SubmitButton>
            </form>
          </>
        ) : (
          <>
            {sentMessage ? <FormAlert variant="info">{sentMessage}</FormAlert> : null}
            <p className="admin-login__lede">
              Enter the code sent to <strong>{email.trim()}</strong> and choose a new password. It will be your
              password everywhere you sign in to JMK.
            </p>
            <form className="form" onSubmit={(event) => void reset(event)} noValidate>
              {formError ? <FormAlert variant="error">{formError}</FormAlert> : null}
              <TextField
                label="6-digit code"
                name="resetCode"
                type="text"
                inputMode="numeric"
                value={code}
                onChange={(value) => setCode(value.replace(/\D/g, '').slice(0, 6))}
                error={errors.code}
                required
                autoComplete="one-time-code"
              />
              <TextField
                label="New password"
                name="resetPassword"
                type="password"
                value={password}
                onChange={setPassword}
                error={errors.password}
                hint={`At least ${MIN_PASSWORD} characters.`}
                required
                autoComplete="new-password"
              />
              <TextField
                label="Confirm new password"
                name="resetConfirm"
                type="password"
                value={confirm}
                onChange={setConfirm}
                error={errors.confirm}
                required
                autoComplete="new-password"
              />
              <SubmitButton pending={pending} pendingLabel="Saving…">
                Set new password
              </SubmitButton>
            </form>

            <p className="admin-login__aside">
              {wait > 0 ? (
                <span>You can ask for a new code in {wait} s.</span>
              ) : (
                <button type="button" className="link-button" disabled={pending} onClick={() => void sendCode()}>
                  Send a new code
                </button>
              )}
              {' · '}
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  setStep('email');
                  setCode('');
                  setErrors({});
                  setFormError(null);
                }}
              >
                Use a different email
              </button>
            </p>
          </>
        )}

        <p className="admin-login__aside">
          <Link href="/admin/login/">Back to sign in</Link>
        </p>
      </div>
    </div>
  );
}
