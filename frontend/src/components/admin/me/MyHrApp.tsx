'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AdminShell } from '@/components/admin/AdminShell';
import { AdminSessionLoader } from '@/components/admin/Loader';
import {
  HR_APPROVALS_PATH,
  approvesByPermission,
  hasHrOffice,
  hasOwnHrPages,
  isApprover,
  useAdminAccess,
  useAdminSession,
} from '@/components/admin/useAdminSession';
import { FormAlert } from '@/components/forms/Fields';
import { BASE_PATH } from '@/lib/paths';
import { ApprovalsPanel } from './ApprovalsPanel';
import { AttendancePanel } from './AttendancePanel';
import { DocumentsPanel } from './DocumentsPanel';
import { HomePanel } from './HomePanel';
import { LeavePanel } from './LeavePanel';
import { NotificationsPanel } from './NotificationsPanel';
import { PayslipsPanel } from './PayslipsPanel';
import { PermissionPanel } from './PermissionPanel';
import { RequestsPanel } from './RequestsPanel';
import { MyHrNavProvider, isMySection, readUrlParam, type MySection, type SectionParams } from './shared';

/**
 * My HR: the signed-in person's own HR on the website — what the JMK HR app shows on the
 * phone, except checking in and out, which needs the phone's location — and the approval
 * inbox for everyone who approves.
 *
 * One route with internal sections, like the other admin areas, and the section in the
 * address (`?section=`). A section's own view (a filter, a page, an open request) rides in
 * the address too, so a refresh or a shared link reopens it.
 */

const TITLES: Record<MySection, string> = {
  home: 'My HR',
  attendance: 'My attendance',
  leave: 'My leave',
  permission: 'My permission',
  requests: 'My requests',
  payslips: 'My payslips',
  documents: 'My documents',
  notifications: 'Notifications',
  approvals: 'Approvals',
};

type View = { section: MySection; /** Moves on every navigation, so the panel starts afresh. */ visit: number };

export function MyHrApp() {
  const { status, email, configError, handleUnauthorized, signOut } = useAdminSession();
  const access = useAdminAccess();
  const [view, setView] = useState<View>({ section: 'home', visit: 0 });

  // The address is read after mount: the page is exported as static HTML, with no window.
  useEffect(() => {
    const read = () => {
      const value = readUrlParam('section');
      setView((current) => ({ section: isMySection(value) ? value : 'home', visit: current.visit + 1 }));
    };
    read();
    window.addEventListener('popstate', read);
    return () => window.removeEventListener('popstate', read);
  }, []);

  /*
   * A new history entry per section; within a section, panels replace their own
   * parameters. `params` open a particular thing there — a request, a filled-in form.
   */
  const go = useCallback((section: MySection, params?: SectionParams, replace = false) => {
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set('section', section);
    for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, value);
    if (replace) window.history.replaceState({ section }, '', url);
    else window.history.pushState({ section }, '', url);
    setView((current) => ({ section, visit: current.visit + 1 }));
    window.scrollTo({ top: 0 });
  }, []);

  const nav = useMemo(() => ({ go: (section: MySection, params?: SectionParams) => go(section, params) }), [go]);

  /*
   * The HR office's approvals are under HR management: an old link or a notice that leads
   * to Approvals here goes there instead (its filter and page with it), as does someone in
   * the office with no HR pages of their own here (no profile, or an administrator).
   */
  const toOffice = access !== null && hasHrOffice(access) && (view.section === 'approvals' || !hasOwnHrPages(access));
  useEffect(() => {
    if (status !== 'signedIn' || !toOffice || !access) return;
    // Someone in the office who decides nothing and has no profile: HR management's front page.
    const forApprovals = view.section === 'approvals' || isApprover(access);
    const url = new URL(`${BASE_PATH}${forApprovals ? HR_APPROVALS_PATH : '/admin/hr/'}`, window.location.origin);
    const current = new URLSearchParams(window.location.search);
    if (view.section === 'approvals') {
      for (const key of ['type', 'page']) {
        const value = current.get(key);
        if (value) url.searchParams.set(key, value);
      }
    }
    window.location.replace(url.toString());
  }, [status, access, toOffice, view.section]);

  /*
   * Someone with no HR profile of their own is here for Approvals; and Permission is not
   * a page when the company does not offer it.
   */
  useEffect(() => {
    if (status !== 'signedIn' || !access || toOffice) return;
    if (view.section !== 'approvals' && !hasOwnHrPages(access) && isApprover(access)) go('approvals', undefined, true);
    else if (view.section === 'permission' && access.permissionEnabled === false) go('home', undefined, true);
  }, [status, access, toOffice, view.section, go]);

  if (status === 'checking' || toOffice) return <AdminSessionLoader />;

  if (status === 'unavailable') {
    return (
      <div className="admin-login">
        <div className="admin-login__card">
          <p className="eyebrow">JMK Global Holdings</p>
          <h1 style={{ fontSize: 'var(--text-2xl)' }}>Unavailable</h1>
          <div style={{ marginTop: '1.25rem' }}>
            <FormAlert variant="error">{configError}</FormAlert>
          </div>
        </div>
      </div>
    );
  }

  // 'signedOut' — a redirect to /admin/login/ is already in flight.
  if (status !== 'signedIn') return null;

  /*
   * Whether Approvals is theirs can wait on the inbox count (someone standing in for a
   * manager holds no approving role). Until it is known, wait rather than flash "no access".
   */
  const settling =
    access !== null &&
    access.approvalsPending === null &&
    !approvesByPermission(access) &&
    (!hasOwnHrPages(access) || view.section === 'approvals');
  if (settling) return <AdminSessionLoader />;

  const { section, visit } = view;

  return (
    <AdminShell
      area="me"
      activeKey={section}
      onNavigate={(key) => {
        if (isMySection(key)) go(key);
      }}
      title={TITLES[section]}
      email={email}
      onSignOut={() => void signOut()}
    >
      {/*
        Each panel is mounted only while visible, and anew on every navigation (`visit`),
        so its requests are aborted on the way out and it reads its view from the address.
      */}
      <MyHrNavProvider value={nav}>
        {section === 'home' ? <HomePanel key={visit} onUnauthorized={handleUnauthorized} /> : null}
        {section === 'attendance' ? <AttendancePanel key={visit} onUnauthorized={handleUnauthorized} /> : null}
        {section === 'leave' ? <LeavePanel key={visit} onUnauthorized={handleUnauthorized} /> : null}
        {section === 'permission' ? <PermissionPanel key={visit} onUnauthorized={handleUnauthorized} /> : null}
        {section === 'requests' ? <RequestsPanel key={visit} onUnauthorized={handleUnauthorized} /> : null}
        {section === 'payslips' ? <PayslipsPanel key={visit} onUnauthorized={handleUnauthorized} /> : null}
        {section === 'documents' ? <DocumentsPanel key={visit} onUnauthorized={handleUnauthorized} /> : null}
        {section === 'notifications' ? (
          <NotificationsPanel key={visit} onUnauthorized={handleUnauthorized} />
        ) : null}
        {section === 'approvals' ? <ApprovalsPanel key={visit} onUnauthorized={handleUnauthorized} /> : null}
      </MyHrNavProvider>
    </AdminShell>
  );
}
