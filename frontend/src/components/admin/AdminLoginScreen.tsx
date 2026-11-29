'use client';

import { useEffect, useState } from 'react';
import { AdminLogin } from '@/components/admin/AdminLogin';
import { AdminSessionLoader } from '@/components/admin/Loader';
import { landingPath } from '@/components/admin/useAdminSession';
import { FormAlert } from '@/components/forms/Fields';
import { adminApi } from '@/lib/api';
import { BASE_PATH } from '@/lib/paths';

/**
 * The sign-in page's behaviour, separated from its route so the route file stays a
 * server component and keeps its `metadata` export.
 *
 * Two things happen here that the bare `<AdminLogin>` form does not do:
 *
 *  1. An already-signed-in visitor is sent onwards instead of being asked to sign in
 *     again. Bookmarking the login page is the natural thing to do once it has its own
 *     URL, and being made to re-enter a password on every visit to that bookmark would
 *     be a step backwards from the inline form it replaces.
 *  2. `?next=` is honoured, so being bounced here from a deep link returns you to it.
 */

/** Home, which itself sends someone with only My HR on to it. */
const DEFAULT_DESTINATION = '/admin/';

/**
 * Resolves where to go after signing in.
 *
 * `next` arrives in the query string, so it is attacker-controllable in a link. Anything
 * that is not a path on this origin beginning `/admin/` is discarded: without that check
 * a crafted `/admin/login/?next=https://phish.example` would send someone who has just
 * typed their administrator password to another site, and the redirect would look like
 * part of a legitimate sign-in.
 */
function safeDestination(raw: string | null): string | null {
  if (!raw) return null;

  // A protocol-relative URL ("//evil.example") is same-origin to `new URL` but not to a
  // browser following the link, so it is rejected before parsing.
  if (raw.startsWith('//')) return DEFAULT_DESTINATION;

  let target: URL;
  try {
    target = new URL(raw, window.location.origin);
  } catch {
    return DEFAULT_DESTINATION;
  }

  if (target.origin !== window.location.origin) return DEFAULT_DESTINATION;

  const withoutBase = BASE_PATH && target.pathname.startsWith(BASE_PATH)
    ? target.pathname.slice(BASE_PATH.length)
    : target.pathname;

  if (!withoutBase.startsWith('/admin/')) return DEFAULT_DESTINATION;
  if (withoutBase.startsWith('/admin/login') || withoutBase.startsWith('/admin/forgot-password')) {
    return DEFAULT_DESTINATION;
  }

  return `${withoutBase}${target.search}`;
}

/**
 * With no `next`, Home — so someone without Telecalling does not land on a page that only
 * says "no access". Someone whose only thing here is their own HR (an employee, a manager)
 * lands on My HR.
 */
const firstOpenable = landingPath;

export function AdminLoginScreen() {
  const [checking, setChecking] = useState(true);
  const [notice, setNotice] = useState<{ variant: 'error' | 'success'; text: string } | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);

    if (params.get('reason') === 'expired') {
      setNotice({ variant: 'error', text: 'Your session ended. Please sign in again.' });
    } else if (params.get('reason') === 'reset') {
      setNotice({ variant: 'success', text: 'Your password has been changed. Sign in with your new password.' });
    }

    let cancelled = false;

    // Skip the form entirely if the cookie is still good.
    adminApi
      .session()
      .then((session) => {
        if (cancelled) return;
        window.location.replace(`${BASE_PATH}${safeDestination(params.get('next')) ?? firstOpenable(session)}`);
      })
      .catch(() => {
        if (!cancelled) setChecking(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  if (checking) {
    return <AdminSessionLoader />;
  }

  return (
    <>
      {notice ? (
        <div className="admin-login__notice">
          <FormAlert variant={notice.variant}>{notice.text}</FormAlert>
        </div>
      ) : null}

      <AdminLogin
        onSuccess={() => {
          const next = safeDestination(new URLSearchParams(window.location.search).get('next'));
          if (next) {
            window.location.replace(`${BASE_PATH}${next}`);
            return;
          }
          adminApi
            .session()
            .then((session) => window.location.replace(`${BASE_PATH}${firstOpenable(session)}`))
            .catch(() => window.location.replace(`${BASE_PATH}${DEFAULT_DESTINATION}`));
        }}
      />
    </>
  );
}
