'use client';

import { useEffect } from 'react';
import { canOpenArea } from '@/components/admin/AdminNav';
import { AdminShell } from '@/components/admin/AdminShell';
import { AdminSessionLoader } from '@/components/admin/Loader';
import { landingPath, useAdminAccess, useAdminSession } from '@/components/admin/useAdminSession';
import { FormAlert } from '@/components/forms/Fields';
import { BASE_PATH } from '@/lib/paths';
import { HomePanel } from './HomePanel';

/**
 * `/admin/`: Home, for anyone with an office area. Someone whose only area is their own
 * HR is sent on to My HR, the same place sign-in sends them; not signed in, to sign in.
 */
export function HomeApp() {
  const { status, email, configError, handleUnauthorized, signOut } = useAdminSession();
  const access = useAdminAccess();
  const elsewhere = status === 'signedIn' && access !== null && !canOpenArea('home', access);

  useEffect(() => {
    if (!elsewhere || !access) return;
    window.location.replace(
      `${BASE_PATH}${landingPath({
        apps: access.apps,
        canManageAccess: access.canManageAccess,
        canManageRoles: access.canManageRoles,
        selfService: access.selfService,
      })}`,
    );
  }, [elsewhere, access]);

  if (status === 'checking' || elsewhere) return <AdminSessionLoader message="Opening your pages…" />;

  if (status === 'unavailable') {
    return (
      <div className="admin-login">
        <div className="admin-login__card">
          <p className="eyebrow">JMK Global Holdings</p>
          <h1 style={{ fontSize: 'var(--text-2xl)' }}>Admin unavailable</h1>
          <div style={{ marginTop: '1.25rem' }}>
            <FormAlert variant="error">{configError}</FormAlert>
          </div>
        </div>
      </div>
    );
  }

  // 'signedOut' — a redirect to /admin/login/ is already in flight.
  if (status !== 'signedIn') return null;

  return (
    <AdminShell area="home" activeKey="home" onNavigate={() => undefined} title="Home" email={email} onSignOut={() => void signOut()}>
      <HomePanel email={email} onUnauthorized={handleUnauthorized} />
    </AdminShell>
  );
}
