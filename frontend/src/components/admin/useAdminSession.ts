'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ApiError, adminApi, type AdminSessionInfo, type LauncherApp } from '@/lib/api';
import { BASE_PATH } from '@/lib/paths';
import { approvalsApi, selfServiceApi, type SelfService } from '@/lib/selfService';

/**
 * Which applications the signed-in person can open, and whether "Accounts and access"
 * is theirs — from the session check, for the app switcher and the sidebar.
 *
 * A small module store rather than a prop: every admin screen already calls
 * `useAdminSession`, and the shell that shows the switcher is rendered by each of them,
 * so publishing it here reaches the shell without threading it through every screen.
 * `null` until the session check has answered.
 */
export type AdminAccess = {
  apps: LauncherApp[];
  canManageAccess: boolean;
  canManageRoles: boolean;
  /** Every permission the person holds. The server checks each request regardless. */
  permissions: ReadonlySet<string>;
  /** Their own HR profile, for the "My HR" pages (phase 7). */
  selfService: SelfService;
  /**
   * Requests waiting in their approval inbox, for the sidebar's count and for showing
   * Approvals at all. Null until known; 0 for someone who approves nothing.
   */
  approvalsPending: number | null;
  /** Whether Permission (a few hours off) is offered. Null until known. */
  permissionEnabled: boolean | null;
};

let currentAccess: AdminAccess | null = null;
const accessListeners = new Set<() => void>();

function publishAccess(next: AdminAccess | null): void {
  currentAccess = next;
  for (const listener of accessListeners) listener();
}

/** Changes part of the published access, if a session is still published. */
function updateAccess(patch: Partial<AdminAccess>): void {
  if (currentAccess) publishAccess({ ...currentAccess, ...patch });
}

/** They have an HR profile of their own. */
export function hasHrProfile(access: AdminAccess): boolean {
  return access.selfService.hr !== null;
}

/**
 * My HR's own pages (attendance, leave, payslips…) are theirs: an HR profile, and not an
 * administrator. Administrators — whoever manages Accounts & access — only approve and
 * manage on the website, even when an HR profile is linked to their account (one made to
 * try the HR app, say); the HR app on their phone is unaffected.
 */
export function hasOwnHrPages(access: AdminAccess): boolean {
  return hasHrProfile(access) && !access.canManageAccess;
}

/** Approves by role: manages a team, or holds any HR approval permission. */
export function approvesByPermission(access: AdminAccess): boolean {
  for (const code of access.permissions) {
    if (code === 'hrm.team.manage' || /^hrm\.[a-z_]+\.approve$/.test(code)) return true;
  }
  return false;
}

/**
 * Whether the approval inbox is theirs: they approve by role, or something is waiting for
 * them anyway (named in a workflow, or standing in for someone).
 */
export function isApprover(access: AdminAccess): boolean {
  return approvesByPermission(access) || (access.approvalsPending ?? 0) > 0;
}

/** They open HR management on the website: the HR office. */
export function hasHrOffice(access: AdminAccess): boolean {
  return access.apps.some((app) => app.code === 'hrm');
}

/**
 * Where the approval inbox lives. For the HR office it is a section of HR management, beside
 * the leave and requests it decides; My HR shows it only to approvers outside the office
 * (team managers), so nobody sees two inboxes or a "My HR" they have no use for.
 */
export const HR_APPROVALS_PATH = '/admin/hr/?section=approvals';

/** Whether `/api/approvals` can answer for them at all: it needs HR Management. */
function mayHaveApprovals(access: AdminAccess): boolean {
  return hasHrProfile(access) || hasHrOffice(access);
}

/**
 * Asks how many approvals are waiting, and publishes the count. Called after the session
 * check, and by the inbox after each decision so the sidebar's count follows.
 */
export async function refreshApprovalsPending(): Promise<void> {
  const access = currentAccess;
  if (!access) return;
  const pending = mayHaveApprovals(access) ? await approvalsApi.count().catch(() => 0) : 0;
  updateAccess({ approvalsPending: pending });
}

/**
 * The two facts the sidebar needs beyond the session itself: how many approvals wait, and
 * whether Permission is offered. Asked once per page, in parallel, after the session.
 * A failure is not an error worth showing here: the count falls back to none, and an
 * unknown policy leaves Permission in the sidebar for its own page to explain.
 */
async function loadSidebarFacts(access: AdminAccess): Promise<void> {
  const [pending, permissionEnabled] = await Promise.all([
    mayHaveApprovals(access) ? approvalsApi.count().catch(() => 0) : Promise.resolve(0),
    hasHrProfile(access)
      ? selfServiceApi.permissions
          .policy()
          .then((policy) => policy.enabled)
          .catch(() => null)
      : Promise.resolve(false),
  ]);
  updateAccess({ approvalsPending: pending, permissionEnabled });
}

const DEFAULT_LANDING = '/admin/telecalling/';

/**
 * Where someone lands after signing in: Home for anyone with an office area (Telecalling,
 * HR management, the website's records, Administration), else their own My HR.
 */
export function landingPath(
  session: Pick<AdminSessionInfo, 'apps' | 'canManageAccess' | 'canManageRoles' | 'selfService'>,
): string {
  // Home, for anyone with an office area: what needs them now, and their usual pages.
  if ((session.apps?.length ?? 0) > 0 || session.canManageAccess || session.canManageRoles) return HOME_PATH;
  if (session.selfService?.hr) return '/admin/me/';
  return DEFAULT_LANDING;
}

/** The admin Home (`/admin/`). */
export const HOME_PATH = '/admin/';

export function useAdminAccess(): AdminAccess | null {
  return useSyncExternalStore(
    (listener) => {
      accessListeners.add(listener);
      return () => accessListeners.delete(listener);
    },
    () => currentAccess,
    () => null,
  );
}

/**
 * The admin session, and the redirect to the sign-in page when there isn't one.
 *
 * Both admin applications previously carried their own copy of this: a `session` state,
 * a `checking` flag, a `useEffect` calling `adminApi.session()`, and an inline
 * `<AdminLogin>` rendered in place when the check failed. Two copies meant two slightly
 * different behaviours — only one of them showed a "your session ended" notice — and it
 * meant the sign-in form appeared at whatever admin URL you happened to be on, so there
 * was no single address to bookmark or to send to a new member of staff.
 *
 * Sign-in now lives at `/admin/login/` and this hook sends unauthenticated visitors
 * there, carrying where they were trying to go.
 */

export const ADMIN_LOGIN_PATH = '/admin/login/';

/**
 * `signedOut` is not a state any screen renders.
 *
 * By the time it is set, a redirect has already been issued. It exists so a caller can
 * render nothing at all rather than flashing a panel of empty tables in the moment
 * before the browser leaves the page.
 *
 * `unavailable` is the exception that must not redirect — see `configError` below.
 */
export type AdminSessionStatus = 'checking' | 'signedIn' | 'signedOut' | 'unavailable';

type AdminSession = {
  status: AdminSessionStatus;
  email: string | null;
  /**
   * Set when the API is not configured at all, rather than when the visitor is simply
   * not signed in.
   *
   * On a frontend-only deployment there is no API to talk to, and every session check
   * fails for a reason that has nothing to do with credentials. Redirecting to the login
   * page there would be a loop — the login page checks the session too — and offering a
   * password field would blame the user for a deployment problem. So this case stops and
   * states what is wrong.
   */
  configError: string | null;
  /** Call when a request returns 401 mid-session. Sends the user to sign in again. */
  handleUnauthorized: () => void;
  signOut: () => Promise<void>;
};

/**
 * Builds a sign-in URL that remembers the current page.
 *
 * `next` is deliberately reduced to a path before being put in the query string. Taking
 * the caller's full URL would let `/admin/login/?next=https://elsewhere.example` turn
 * this into an open redirect, and the login page trusts this parameter enough to
 * navigate to it.
 */
export function loginUrl(options: { next?: string; reason?: 'expired' } = {}): string {
  const url = new URL(`${BASE_PATH}${ADMIN_LOGIN_PATH}`, window.location.origin);

  if (options.next) {
    const target = new URL(options.next, window.location.origin);
    url.searchParams.set('next', `${target.pathname}${target.search}`);
  }

  if (options.reason) url.searchParams.set('reason', options.reason);

  return url.toString();
}

export function useAdminSession(): AdminSession {
  const [status, setStatus] = useState<AdminSessionStatus>('checking');
  const [email, setEmail] = useState<string | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    adminApi
      .session()
      .then((value) => {
        if (cancelled) return;
        const access: AdminAccess = {
          apps: value.apps ?? [],
          canManageAccess: value.canManageAccess === true,
          canManageRoles: value.canManageRoles === true,
          permissions: new Set(value.permissions ?? []),
          selfService: { hr: value.selfService?.hr ?? null },
          approvalsPending: null,
          permissionEnabled: null,
        };
        publishAccess(access);
        void loadSidebarFacts(access);
        setEmail(value.email);
        setStatus('signedIn');
      })
      .catch((caught: unknown) => {
        if (cancelled) return;

        if (caught instanceof ApiError && caught.code === 'api_not_configured') {
          setConfigError(caught.message);
          setStatus('unavailable');
          return;
        }

        /*
         * `replace`, not `assign`: the page we are leaving is one the visitor cannot
         * see, so leaving it in the history only means Back lands them here and bounces
         * them out again.
         */
        setStatus('signedOut');
        window.location.replace(loginUrl({ next: window.location.href }));
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const handleUnauthorized = useCallback(() => {
    setStatus('signedOut');
    window.location.replace(loginUrl({ next: window.location.href, reason: 'expired' }));
  }, []);

  const signOut = useCallback(async () => {
    try {
      await adminApi.logout();
    } finally {
      /*
       * Cleared regardless of whether the API call succeeded. A sign-out that can fail is
       * a sign-out nobody trusts, and the cookie is httpOnly — if the request did not
       * land, the session is still live server-side, but keeping the user on an admin
       * screen because of it is worse than sending them to the login page.
       */
      setStatus('signedOut');
      window.location.replace(loginUrl());
    }
  }, []);

  return { status, email, configError, handleUnauthorized, signOut };
}
