'use client';

import { useCallback, useEffect, useState } from 'react';
import { AREAS } from '@/components/admin/AdminNav';
import { AdminShell } from '@/components/admin/AdminShell';
import { AdminSessionLoader } from '@/components/admin/Loader';
import { ApprovalsPanel } from '@/components/admin/me/ApprovalsPanel';
import { approvesByPermission, useAdminAccess, useAdminSession } from '@/components/admin/useAdminSession';
import { FormAlert } from '@/components/forms/Fields';
import { HrAttendancePanel } from './HrAttendancePanel';
import { HrAuditPanel } from './HrAuditPanel';
import { HrCorrectionsPanel } from './HrCorrectionsPanel';
import { HrDashboardPanel } from './HrDashboardPanel';
import { HrDocumentsPanel } from './HrDocumentsPanel';
import { HrEmployeesPanel } from './HrEmployeesPanel';
import { HrLeavePanel } from './HrLeavePanel';
import { HrOrganisationPanel } from './HrOrganisationPanel';
import { HrPayrollPanel } from './HrPayrollPanel';
import { HrPermissionPanel } from './HrPermissionPanel';
import { HrReportingPanel } from './HrReportingPanel';
import { HrReportsPanel } from './HrReportsPanel';
import { HrRequestsPanel } from './HrRequestsPanel';
import { HrWorkflowsPanel } from './HrWorkflowsPanel';
import { HrWorkplacesPanel } from './HrWorkplacesPanel';

/**
 * The HR admin application.
 *
 * One route with internal sections, matching `TelecallingApp` and for the same reason:
 * under a static export each route is a separate document, so four routes would mean
 * four full page loads and four session checks to move between them.
 *
 * The section list lives in `AdminNav`, which renders the sidebar for every admin area.
 * Declaring it twice would let the sidebar and the panel switch disagree, and the
 * sidebar is the half that has to match reality.
 */

const HR = AREAS.find((group) => group.area === 'hr');

if (!HR) {
  throw new Error('AdminNav has no hr area — the sidebar and this shell disagree.');
}

const SECTIONS = HR.items;

type Section =
  | 'dashboard'
  | 'approvals'
  | 'people'
  | 'attendance'
  | 'corrections'
  | 'leave'
  | 'permission'
  | 'requests'
  | 'documents'
  | 'payroll'
  | 'reports'
  | 'workplaces'
  | 'organisation'
  | 'reporting'
  | 'workflows'
  | 'audit';

/** Where HR opens: the day at a glance, then whatever needs a decision. */
const DEFAULT_SECTION: Section = 'dashboard';

function isSection(value: string | null): value is Section {
  return value !== null && SECTIONS.some((section) => section.key === value);
}

/**
 * Keeps the visible section in the URL.
 *
 * There is no router to lean on: the page is a static document and Next's router would
 * trigger a navigation. `history.pushState` plus a `popstate` listener gives shareable
 * links and a working Back button without one.
 */
function useSection(): [Section, (next: Section) => void] {
  const [section, setSection] = useState<Section>(DEFAULT_SECTION);

  // Read on mount rather than during render — `window` does not exist while the page
  // is prerendered at build time.
  useEffect(() => {
    const initial = new URLSearchParams(window.location.search).get('section');
    if (isSection(initial)) setSection(initial);

    const onPop = () => {
      const value = new URLSearchParams(window.location.search).get('section');
      setSection(isSection(value) ? value : DEFAULT_SECTION);
    };

    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const go = useCallback((next: Section) => {
    setSection(next);
    const url = new URL(window.location.href);
    /*
     * Only `section` survives a switch. Panels keep their own state in the query string
     * (`?leaveTab=`, `?request=`), and carrying one panel's parameters into another would
     * leave them to be misread there — or restored on a later visit nobody asked for.
     */
    url.search = '';
    url.searchParams.set('section', next);
    window.history.pushState({ section: next }, '', url);
  }, []);

  return [section, go];
}

export function HrApp() {
  const { status, email, configError, handleUnauthorized, signOut } = useAdminSession();
  const access = useAdminAccess();
  const [section, setSection] = useSection();

  if (status === 'checking') {
    return <AdminSessionLoader />;
  }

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

  // 'signedOut' — a redirect to /admin/login/ is already in flight, so render nothing
  // rather than flashing an empty screen on the way out.
  if (status !== 'signedIn') return null;

  /*
   * Whether Approvals is theirs can wait on the inbox count (someone standing in for an
   * approver holds no approving role). Until it is known, wait rather than flash "no access".
   */
  if (section === 'approvals' && access !== null && access.approvalsPending === null && !approvesByPermission(access)) {
    return <AdminSessionLoader />;
  }

  const label = SECTIONS.find((item) => item.key === section)?.label ?? 'HR';

  return (
    <AdminShell
      area="hr"
      activeKey={section}
      onNavigate={(key) => {
        if (isSection(key)) setSection(key);
      }}
      title={label}
      email={email}
      onSignOut={() => void signOut()}
    >
      {/*
        Each panel is mounted only while visible and unmounts on switch, so its
        in-flight requests are aborted and it refetches on return.
      */}
      {section === 'dashboard' ? (
        <HrDashboardPanel onUnauthorized={handleUnauthorized} />
      ) : null}
      {section === 'approvals' ? <ApprovalsPanel onUnauthorized={handleUnauthorized} /> : null}
      {section === 'people' ? <HrEmployeesPanel onUnauthorized={handleUnauthorized} /> : null}
      {section === 'attendance' ? (
        <HrAttendancePanel onUnauthorized={handleUnauthorized} />
      ) : null}
      {section === 'corrections' ? (
        <HrCorrectionsPanel onUnauthorized={handleUnauthorized} />
      ) : null}
      {section === 'leave' ? <HrLeavePanel onUnauthorized={handleUnauthorized} /> : null}
      {section === 'permission' ? (
        <HrPermissionPanel onUnauthorized={handleUnauthorized} />
      ) : null}
      {section === 'requests' ? <HrRequestsPanel onUnauthorized={handleUnauthorized} /> : null}
      {section === 'documents' ? (
        <HrDocumentsPanel onUnauthorized={handleUnauthorized} />
      ) : null}
      {section === 'payroll' ? <HrPayrollPanel onUnauthorized={handleUnauthorized} /> : null}
      {section === 'reports' ? <HrReportsPanel onUnauthorized={handleUnauthorized} /> : null}
      {section === 'workplaces' ? (
        <HrWorkplacesPanel onUnauthorized={handleUnauthorized} />
      ) : null}
      {section === 'organisation' ? (
        <HrOrganisationPanel onUnauthorized={handleUnauthorized} />
      ) : null}
      {section === 'reporting' ? <HrReportingPanel onUnauthorized={handleUnauthorized} /> : null}
      {section === 'workflows' ? <HrWorkflowsPanel onUnauthorized={handleUnauthorized} /> : null}
      {section === 'audit' ? <HrAuditPanel onUnauthorized={handleUnauthorized} /> : null}
    </AdminShell>
  );
}
