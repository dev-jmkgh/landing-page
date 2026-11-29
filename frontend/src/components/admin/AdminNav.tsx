'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Icon, type IconName } from '@/components/ui/Icon';
import type { AppCode } from '@/lib/api';
import { hasHrOffice, hasOwnHrPages, isApprover, useAdminAccess, type AdminAccess } from './useAdminSession';

/**
 * The admin sidebar.
 *
 * This exists because the two admin applications were mutually invisible. Enquiries and
 * applications live at `/admin/enquiries/`, the seven telecalling sections at
 * `/admin/telecalling/`, and only the telecalling shell had a link to the other one —
 * so anyone who opened the enquiries screen saw two tabs and had no way to discover that
 * the rest of the system existed.
 *
 * One map, declared once here, is rendered by both. Adding a section means adding a row
 * to `AREAS` rather than remembering to edit two shells.
 */

/**
 * An "area" is one exported route with its own document.
 *
 * The distinction matters for navigation: moving within an area is a state change, and
 * moving between areas is a real page load. The static export gives each route its own
 * HTML file, so there is no way to make the second case cheap — but there is also no
 * reason to make the first case expensive, which is why this is not simply nine links.
 */
export type AdminArea = 'home' | 'me' | 'records' | 'telecalling' | 'hr' | 'accounts';

type NavItem = {
  key: string;
  label: string;
  icon: IconName;
  /** The query parameter this area uses to address its own sections. */
  param: string;
  /** The permission that opens it (migration 043). Hidden from anyone without it. */
  permission?: string;
  /** Instead of a permission: who sees it. My HR follows the person's own HR profile. */
  visible?: (access: AdminAccess) => boolean;
  /** A count beside the label, for work waiting. Nothing shows at 0. */
  count?: (access: AdminAccess) => number | null;
};

/** My HR's own pages: anyone with an HR profile, except administrators (`hasOwnHrPages`). */
const ownHr = (access: AdminAccess) => hasOwnHrPages(access);

/**
 * The approval inbox in My HR: for approvers outside the HR office, such as team managers.
 * The HR office has it under HR management instead (see `HR_APPROVALS_PATH`).
 */
const approvesOutsideOffice = (access: AdminAccess) => isApprover(access) && !hasHrOffice(access);

type NavGroup = {
  area: AdminArea;
  title: string;
  path: string;
  param: string;
  items: NavItem[];
};

export const AREAS: NavGroup[] = [
  /*
   * My HR (phase 7): the signed-in person's own attendance, leave and requests — the HR
   * app's screens on the website — and, for a team manager, the approvals waiting for them.
   * Not an application anyone is given: it follows their own HR profile. Someone in the HR
   * office who only approves and manages has no profile, so no My HR: their approvals are
   * under HR management. Administrators never get My HR's own pages, profile or not.
   */
  {
    area: 'me',
    title: 'My HR',
    path: '/admin/me/',
    param: 'section',
    items: [
      { key: 'home', label: 'Home', icon: 'chart', param: 'section', visible: ownHr },
      { key: 'attendance', label: 'Attendance', icon: 'clock', param: 'section', visible: ownHr },
      { key: 'leave', label: 'Leave', icon: 'calendar', param: 'section', visible: ownHr },
      {
        key: 'permission',
        label: 'Permission',
        icon: 'hourglass',
        param: 'section',
        visible: (access) => ownHr(access) && access.permissionEnabled !== false,
      },
      { key: 'requests', label: 'Requests', icon: 'inbox', param: 'section', visible: ownHr },
      { key: 'payslips', label: 'Payslips', icon: 'wallet', param: 'section', visible: ownHr },
      { key: 'documents', label: 'Documents', icon: 'file', param: 'section', visible: ownHr },
      { key: 'notifications', label: 'Notifications', icon: 'megaphone', param: 'section', visible: ownHr },
      {
        key: 'approvals',
        label: 'Approvals',
        icon: 'check',
        param: 'section',
        visible: approvesOutsideOffice,
        count: (access) => access.approvalsPending,
      },
    ],
  },
  {
    area: 'records',
    title: 'Website',
    path: '/admin/enquiries/',
    param: 'tab',
    items: [
      { key: 'enquiries', label: 'Enquiries', icon: 'inbox', param: 'tab', permission: 'enquiries.enquiries.view' },
      { key: 'applications', label: 'Applications', icon: 'briefcase', param: 'tab', permission: 'enquiries.applications.view' },
    ],
  },
  {
    area: 'telecalling',
    title: 'Telecalling',
    path: '/admin/telecalling/',
    param: 'section',
    items: [
      { key: 'dashboard', label: 'Dashboard', icon: 'chart', param: 'section', permission: 'telecalling.dashboard.view' },
      { key: 'leads', label: 'Leads', icon: 'target', param: 'section', permission: 'telecalling.leads.view_all' },
      { key: 'followups', label: 'Follow-ups', icon: 'clock', param: 'section', permission: 'telecalling.followups.view_all' },
      { key: 'calls', label: 'Calls', icon: 'phone', param: 'section', permission: 'telecalling.calls.view_all' },
      { key: 'employees', label: 'Employees', icon: 'users', param: 'section', permission: 'telecalling.employees.view' },
      { key: 'reports', label: 'Reports', icon: 'ledger', param: 'section', permission: 'telecalling.reports.view' },
      { key: 'settings', label: 'Settings', icon: 'shield', param: 'section', permission: 'telecalling.settings.view' },
    ],
  },
  /*
   * HR is its own area, not a section of Telecalling.
   *
   * The two products have separate account tables, so the people listed here are not the
   * people listed under Telecalling → Employees, even where they are the same human.
   * Nesting HR inside Telecalling would imply one roster behind both screens, and an
   * administrator who approved somebody in one place would reasonably expect them to be
   * able to sign in to the other.
   */
  {
    area: 'hr',
    // "HR management", not "HR": beside "My HR" (one's own leave, attendance…) the bare word
    // read as the same thing twice, with the same section names under both.
    title: 'HR management',
    path: '/admin/hr/',
    param: 'section',
    items: [
      { key: 'dashboard', label: 'Dashboard', icon: 'chart', param: 'section', permission: 'hrm.dashboard.view' },
      // Everything waiting for this person's decision, across leave, permission, corrections
      // and requests: the HR office's inbox (in My HR for approvers outside the office).
      {
        key: 'approvals',
        label: 'Approvals',
        icon: 'check',
        param: 'section',
        visible: isApprover,
        count: (access) => access.approvalsPending,
      },
      { key: 'people', label: 'Employees', icon: 'award', param: 'section', permission: 'hrm.employees.view' },
      { key: 'attendance', label: 'Attendance', icon: 'clock', param: 'section', permission: 'hrm.attendance.view' },
      { key: 'corrections', label: 'Corrections', icon: 'file', param: 'section', permission: 'hrm.corrections.view' },
      { key: 'leave', label: 'Leave', icon: 'calendar', param: 'section', permission: 'hrm.leave.view' },
      { key: 'permission', label: 'Permission', icon: 'hourglass', param: 'section', permission: 'hrm.permission.view' },
      { key: 'requests', label: 'Requests', icon: 'inbox', param: 'section', permission: 'hrm.requests.view' },
      { key: 'documents', label: 'Documents', icon: 'briefcase', param: 'section', permission: 'hrm.documents.view' },
      { key: 'payroll', label: 'Payroll', icon: 'wallet', param: 'section', permission: 'hrm.payroll.view' },
      { key: 'reports', label: 'Reports', icon: 'ledger', param: 'section', permission: 'hrm.reports.view' },
      { key: 'workplaces', label: 'Workplaces', icon: 'pin', param: 'section', permission: 'hrm.workplaces.view' },
      { key: 'organisation', label: 'Organisation', icon: 'building', param: 'section', permission: 'hrm.organisation.view' },
      { key: 'reporting', label: 'Reporting lines', icon: 'users', param: 'section', permission: 'hrm.hierarchy.view' },
      { key: 'workflows', label: 'Workflows', icon: 'compass', param: 'section', permission: 'hrm.workflows.view' },
      { key: 'audit', label: 'Audit log', icon: 'shield', param: 'section', permission: 'hrm.audit.view' },
    ],
  },
  /*
   * Who may open which application (migration 042). Not an application itself: shown to
   * the administrators who manage access, whatever else they can open.
   */
  {
    area: 'accounts',
    title: 'Administration',
    path: '/admin/accounts/',
    param: 'section',
    items: [
      { key: 'access', label: 'Accounts & access', icon: 'users', param: 'section', permission: 'platform.access.manage' },
      { key: 'roles', label: 'Roles & permissions', icon: 'shield', param: 'section', permission: 'platform.roles.manage' },
    ],
  },
];

/** The application each area belongs to, for hiding the areas a person cannot open. */
export const AREA_APP: Record<AdminArea, AppCode | null> = {
  home: null,
  me: null,
  records: 'enquiries',
  telecalling: 'telecalling',
  hr: 'hrm',
  accounts: null,
};

/**
 * Whether the signed-in person can open an area. Before the session check has answered
 * (`access` null) every area is shown, so the sidebar does not flicker empty.
 */
export function canOpenArea(area: AdminArea, access: AdminAccess | null): boolean {
  if (!access) return true;
  // Home gathers the office areas; someone whose only area is My HR starts there instead.
  if (area === 'home') return access.apps.length > 0 || access.canManageAccess || access.canManageRoles;
  if (area === 'me') return ownHr(access) || approvesOutsideOffice(access);
  const app = AREA_APP[area];
  if (app === null) return access.canManageAccess || access.canManageRoles;
  return access.apps.some((entry) => entry.code === app);
}

/** Whether the person holds the permission that opens one section of an area. */
export function canOpenSection(area: AdminArea, key: string, access: AdminAccess | null): boolean {
  if (!access) return true;
  const item = AREAS.find((group) => group.area === area)?.items.find((entry) => entry.key === key);
  if (!item) return true;
  if (item.visible) return item.visible(access);
  return item.permission === undefined || access.permissions.has(item.permission);
}

export function AdminNav({
  area,
  activeKey,
  onNavigate,
  onDismiss,
}: {
  area: AdminArea;
  activeKey: string;
  /** Switches section within the current area, without a page load. */
  onNavigate: (key: string) => void;
  /** Closes the drawer on narrow screens. No-op on desktop, where it is always open. */
  onDismiss?: () => void;
}) {
  const access = useAdminAccess();

  /*
   * ONE GROUP OPEN AT A TIME. Someone who can open everything had five groups and thirty-odd
   * links in one column, and the page they were on scrolled out of sight. Now the group of
   * the app they are in starts open, and opening another closes it — an accordion, so the
   * sidebar never grows past one app's pages. A heading clicked while open closes it.
   */
  const [openArea, setOpenArea] = useState<AdminArea | null>(area);
  useEffect(() => setOpenArea(area), [area]);
  const toggle = (target: AdminArea) => setOpenArea((current) => (current === target ? null : target));

  const groups = AREAS.filter((group) => canOpenArea(group.area, access));
  /*
   * My HR last when there is anything else: for someone who runs HR or Telecalling, their
   * own leave is not what they opened the portal for. For an employee it is the only area.
   */
  const ordered = groups.length > 1 ? [...groups.filter((g) => g.area !== 'me'), ...groups.filter((g) => g.area === 'me')] : groups;

  return (
    <nav className="admin-nav" aria-label="Admin sections">
      {canOpenArea('home', access) ? (
        <div className="admin-nav__home" data-area="home">
          <Link
            className="admin-nav__link"
            href="/admin/"
            aria-current={area === 'home' ? 'page' : undefined}
            onClick={onDismiss}
          >
            <Icon name="home" size={17} />
            <span>Home</span>
          </Link>
        </div>
      ) : null}
      {ordered.map((group) => {
        const isCurrentArea = group.area === area;
        const open = openArea === group.area;
        const items = group.items.filter((item) => canOpenSection(group.area, item.key, access));
        const waitingInGroup = access
          ? items.reduce((sum, item) => sum + (item.count ? (item.count(access) ?? 0) : 0), 0)
          : 0;
        const listId = `admin-nav-${group.area}`;

        return (
        <div key={group.area} className="admin-nav__group" data-area={group.area}>
          <button
            type="button"
            className="admin-nav__title admin-nav__toggle"
            aria-expanded={open}
            aria-controls={listId}
            data-current={isCurrentArea || undefined}
            onClick={() => toggle(group.area)}
          >
            <span>{group.title}</span>
            {!open && waitingInGroup > 0 ? (
              <span className="admin-nav__count">
                {waitingInGroup}
                <span className="sr-only"> waiting</span>
              </span>
            ) : null}
            <Icon name="chevronDown" size={14} className="admin-nav__chevron" />
          </button>

          {open ? (
          <ul className="admin-nav__list" id={listId}>
            {items.map((item) => {
              const isActive = isCurrentArea && item.key === activeKey;
              const waiting = access && item.count ? (item.count(access) ?? 0) : 0;
              const count =
                waiting > 0 ? (
                  <span className="admin-nav__count">
                    {waiting}
                    <span className="sr-only"> waiting</span>
                  </span>
                ) : null;

              /*
               * Same area: a button, so the panel swaps in place and the shell, the
               * session check and the sidebar are not torn down and rebuilt.
               *
               * Different area: a `next/link`, which Next rewrites for `basePath`. The
               * hand-written `<a href="/admin/enquiries/">` this replaces did not get
               * that rewrite, so it would have broken on a sub-path deployment.
               */
              return (
                <li key={item.key}>
                  {isCurrentArea ? (
                    <button
                      type="button"
                      className="admin-nav__link"
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() => {
                        onNavigate(item.key);
                        onDismiss?.();
                      }}
                    >
                      <Icon name={item.icon} size={17} />
                      <span>{item.label}</span>
                      {count}
                    </button>
                  ) : (
                    <Link
                      className="admin-nav__link"
                      href={`${group.path}?${item.param}=${item.key}`}
                      onClick={onDismiss}
                    >
                      <Icon name={item.icon} size={17} />
                      <span>{item.label}</span>
                      {count}
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
          ) : null}
        </div>
        );
      })}
    </nav>
  );
}
