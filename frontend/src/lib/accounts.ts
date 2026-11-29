import { adminRequest, type AppCode } from './api';

/**
 * Accounts and application access (`/api/admin/accounts`, migration 042).
 *
 * One JMK account per person, with a profile in each app they use. Access to each
 * application is separate from roles: it follows the person's profiles until an
 * administrator switches it on or off, and then that decision stands.
 */

export const APP_LABELS: Record<AppCode, string> = {
  hrm: 'HR Management',
  telecalling: 'Telecalling',
  enquiries: 'Website enquiries',
};

export const APP_ORDER: AppCode[] = ['hrm', 'telecalling', 'enquiries'];

export type AppAccess = {
  enabled: boolean;
  /** True when an administrator decided; false when it follows the profiles. */
  explicit: boolean;
  changedBy: string | null;
  changedAt: string | null;
};

export type AccountSummary = {
  id: number;
  email: string;
  name: string;
  status: 'active' | 'disabled';
  lastLoginAt: string | null;
  /** The administrator configured on the server, who can never be switched off. */
  isRootAdmin: boolean;
  profiles: {
    website: { id: number; isActive: boolean } | null;
    telecalling: { id: number; employeeCode: string; role: string; isActive: boolean; approvalStatus: string } | null;
    hr: {
      id: number;
      employeeCode: string;
      role: string;
      isActive: boolean;
      approvalStatus: string;
      deleted: boolean;
    } | null;
  };
  access: Record<AppCode, AppAccess>;
};

export type AccountPage = { items: AccountSummary[]; total: number; page: number; pageSize: number };

export type AccountListQuery = { q?: string; status?: 'active' | 'disabled'; page?: number; pageSize?: number };

function qs(query: AccountListQuery): string {
  const params = new URLSearchParams();
  if (query.q) params.set('q', query.q);
  if (query.status) params.set('status', query.status);
  if (query.page) params.set('page', String(query.page));
  if (query.pageSize) params.set('pageSize', String(query.pageSize));
  const text = params.toString();
  return text ? `?${text}` : '';
}

const BASE = '/admin/accounts';

export const accountsApi = {
  list: (query: AccountListQuery, signal?: AbortSignal) => adminRequest<AccountPage>(`${BASE}${qs(query)}`, { signal }),

  get: (id: number, signal?: AbortSignal) =>
    adminRequest<{ account: AccountSummary }>(`${BASE}/${id}`, { signal }).then((r) => r.account),

  /** Switching off ends that app's phone sessions at once. */
  setAccess: (id: number, app: AppCode, enabled: boolean) =>
    adminRequest<{ account: AccountSummary; sessionsRevoked: number }>(`${BASE}/${id}/access/${app}`, {
      method: 'PUT',
      body: { enabled },
    }),

  /** Switching off ends every session, phones and website. */
  setStatus: (id: number, active: boolean) =>
    adminRequest<{ account: AccountSummary; sessionsRevoked: number }>(`${BASE}/${id}/status`, {
      method: 'PUT',
      body: { active },
    }),

  signOutEverywhere: (id: number) =>
    adminRequest<{ account: AccountSummary; sessionsRevoked: number }>(`${BASE}/${id}/sign-out`, { method: 'POST' }),

  /** The account's roles in every app, and whether each was chosen or follows the profiles. */
  roles: (id: number, signal?: AbortSignal) =>
    adminRequest<{ roles: AccountAppRoles[] }>(`${BASE}/${id}/roles`, { signal }).then((r) => r.roles),

  /** `null` goes back to the roles the profiles give. */
  setRoles: (id: number, app: RbacApp, roleIds: number[] | null) =>
    adminRequest<{ roles: AccountAppRoles }>(`${BASE}/${id}/roles/${app}`, { method: 'PUT', body: { roleIds } }).then(
      (r) => r.roles,
    ),
};

/* -------------------------------------------------------------------------- */
/* Roles and permissions (migration 043)                                      */
/* -------------------------------------------------------------------------- */

export type RbacApp = 'telecalling' | 'hrm' | 'enquiries' | 'platform';

export const RBAC_APP_ORDER: RbacApp[] = ['telecalling', 'hrm', 'enquiries', 'platform'];

export const RBAC_APP_LABELS: Record<RbacApp, string> = {
  telecalling: 'Telecalling',
  hrm: 'HR Management',
  enquiries: 'Website enquiries',
  platform: 'Administration',
};

/** The base level a role gives the phone app, per app that has one. */
export const LEGACY_LEVELS: Partial<Record<RbacApp, { value: string; label: string }[]>> = {
  telecalling: [
    { value: 'telecaller', label: 'Telecaller' },
    { value: 'supervisor', label: 'Supervisor' },
    { value: 'manager', label: 'Manager' },
    { value: 'admin', label: 'Administrator' },
  ],
  hrm: [
    { value: 'employee', label: 'Employee' },
    { value: 'hr_manager', label: 'Team manager' },
    { value: 'hr_admin', label: 'HR admin (app)' },
  ],
};

export type CataloguePermission = { code: string; app: RbacApp; module: string; action: string; label: string };

export type Role = {
  id: number;
  app: RbacApp;
  code: string;
  name: string;
  description: string | null;
  legacyRole: string | null;
  isSystem: boolean;
  grantsAll: boolean;
  isActive: boolean;
  permissions: string[];
  includes: number[];
  assignedCount: number;
};

export type RoleInput = {
  name: string;
  description: string | null;
  legacyRole: string | null;
  permissions: string[];
  includes: number[];
  isActive?: boolean;
};

export type AccountAppRoles = { app: RbacApp; explicit: boolean; roleIds: number[] };

export const rolesApi = {
  catalogue: (signal?: AbortSignal) =>
    adminRequest<{ permissions: CataloguePermission[] }>('/admin/roles/catalogue', { signal }).then((r) => r.permissions),

  list: (signal?: AbortSignal) => adminRequest<{ roles: Role[] }>('/admin/roles', { signal }).then((r) => r.roles),

  create: (app: RbacApp, input: RoleInput) =>
    adminRequest<{ role: Role }>('/admin/roles', { method: 'POST', body: { app, ...input } }).then((r) => r.role),

  update: (id: number, input: RoleInput) =>
    adminRequest<{ role: Role }>(`/admin/roles/${id}`, { method: 'PATCH', body: input }).then((r) => r.role),

  remove: (id: number) => adminRequest<{ unassigned: number }>(`/admin/roles/${id}`, { method: 'DELETE' }),
};
