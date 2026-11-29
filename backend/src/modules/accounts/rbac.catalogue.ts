/**
 * The permission catalogue and the built-in roles (migration 043).
 *
 * Every protected route names one permission from this list (`requirePermission`), and
 * the service code asks `can(actor, …)` where it used to compare a role against a rank.
 * The application syncs this list into the `permissions` table the first time it checks
 * one, and gives a NEW permission to the built-in roles listed in its `grants` — so adding
 * a permission here, with its grants, is all a new feature needs.
 *
 * THE BUILT-IN ROLES REPRODUCE THE OLD LADDERS EXACTLY. Each permission's `grants` is
 * the set of roles that passed the `requireRole(...)` the route used to carry:
 *
 *   telecalling  telecaller < supervisor < manager < admin   (the telecalling role)
 *   hrm (app)    employee < hr_manager < hr_admin              (the HR app role)
 *   hrm (office) office_viewer < office_admin                  (the HR pages of the website,
 *                which were read by telecalling supervisors and managers and changed by
 *                telecalling admins)
 *
 * Applications: `telecalling`, `hrm` and `enquiries` are the ones in `applications`;
 * `platform` holds what spans them (managing access and roles).
 */

export const RBAC_APPS = ['telecalling', 'hrm', 'enquiries', 'platform'] as const;
export type RbacApp = (typeof RBAC_APPS)[number];

export const ACTIONS = ['view', 'create', 'edit', 'delete', 'approve', 'assign', 'export', 'manage'] as const;

export type PermissionDef = {
  code: string;
  app: RbacApp;
  module: string;
  action: string;
  label: string;
  /** The built-in roles (codes in the same app) that hold it by default. */
  grants: readonly string[];
};

export type SystemRoleDef = {
  app: RbacApp;
  code: string;
  name: string;
  description: string;
  /** The role an older part of the system reads (tokens, role columns), if any. */
  legacyRole: string | null;
  grantsAll?: boolean;
};

/* -------------------------------------------------------------------------- */
/* Ladders                                                                     */
/* -------------------------------------------------------------------------- */

export const TELECALLING_LADDER = ['telecaller', 'supervisor', 'manager', 'admin'] as const;
export const HR_APP_LADDER = ['employee', 'hr_manager', 'hr_admin'] as const;
const OFFICE_LADDER = ['office_viewer', 'office_admin'] as const;

function atLeast<T extends string>(ladder: readonly T[], minimum: T): T[] {
  return ladder.slice(ladder.indexOf(minimum));
}

const tc = (minimum: (typeof TELECALLING_LADDER)[number]) => atLeast(TELECALLING_LADDER, minimum);
const office = (minimum: (typeof OFFICE_LADDER)[number]) => atLeast(OFFICE_LADDER, minimum);
const hrApp = (minimum: (typeof HR_APP_LADDER)[number]) => atLeast(HR_APP_LADDER, minimum);

/* -------------------------------------------------------------------------- */
/* Built-in roles                                                              */
/* -------------------------------------------------------------------------- */

export const SYSTEM_ROLES: readonly SystemRoleDef[] = [
  { app: 'telecalling', code: 'telecaller', name: 'Telecaller', description: 'Works their own leads, calls and follow-ups in the app.', legacyRole: 'telecaller' },
  { app: 'telecalling', code: 'supervisor', name: 'Supervisor', description: 'Sees the whole floor; works leads and follow-ups.', legacyRole: 'supervisor' },
  { app: 'telecalling', code: 'manager', name: 'Manager', description: 'Also assigns in bulk, archives, imports, plays recordings.', legacyRole: 'manager' },
  { app: 'telecalling', code: 'admin', name: 'Administrator', description: 'Everything in Telecalling, including staff and settings.', legacyRole: 'admin' },

  { app: 'hrm', code: 'employee', name: 'Employee', description: 'Their own attendance, leave and payslips in the HR app.', legacyRole: 'employee' },
  { app: 'hrm', code: 'hr_manager', name: 'Team manager', description: 'Also decides their team’s requests in the HR app.', legacyRole: 'hr_manager' },
  { app: 'hrm', code: 'hr_admin', name: 'HR admin (app)', description: 'Also sees every team in the HR app.', legacyRole: 'hr_admin' },
  { app: 'hrm', code: 'office_viewer', name: 'HR office — view', description: 'Reads the HR pages of the website.', legacyRole: null },
  { app: 'hrm', code: 'office_admin', name: 'HR office — admin', description: 'Runs HR on the website: people, leave, payroll and settings.', legacyRole: null },

  { app: 'enquiries', code: 'website_staff', name: 'Website staff', description: 'Reads and updates enquiries and job applications.', legacyRole: null },

  { app: 'platform', code: 'administrator', name: 'Administrator', description: 'Manages who can open which app, and roles.', legacyRole: null },
  { app: 'platform', code: 'super_admin', name: 'Super admin', description: 'Every permission in every app.', legacyRole: null, grantsAll: true },
];

/* -------------------------------------------------------------------------- */
/* Permissions                                                                 */
/* -------------------------------------------------------------------------- */

function perm(code: string, label: string, grants: readonly string[]): PermissionDef {
  const [app, module, action] = code.split('.') as [RbacApp, string, string];
  return { code, app, module, action, label, grants };
}

export const PERMISSIONS: readonly PermissionDef[] = [
  /* ---------------------------------------------------------------- platform */
  perm('platform.access.manage', 'Manage accounts and which apps people can open', ['administrator']),
  perm('platform.roles.manage', 'Manage roles and assign them', ['administrator']),

  /* --------------------------------------------------------------- enquiries */
  perm('enquiries.enquiries.view', 'View website enquiries', ['website_staff']),
  perm('enquiries.enquiries.edit', 'Update enquiry status', ['website_staff']),
  perm('enquiries.applications.view', 'View job applications and résumés', ['website_staff']),
  perm('enquiries.applications.edit', 'Update application status', ['website_staff']),

  /* ------------------------------------------------------------- telecalling */
  perm('telecalling.dashboard.view', 'View the dashboard', tc('supervisor')),
  perm('telecalling.employees.view', 'View staff', tc('supervisor')),
  perm('telecalling.employees.create', 'Add staff', tc('admin')),
  perm('telecalling.employees.edit', 'Edit staff', tc('admin')),
  perm('telecalling.employees.reset_password', 'Reset staff passwords', tc('admin')),
  perm('telecalling.employees.handover', 'Hand over a person’s follow-ups', tc('manager')),
  perm('telecalling.employees.deactivate', 'Deactivate staff', tc('admin')),
  perm('telecalling.registrations.view', 'View sign-ups waiting for approval', tc('supervisor')),
  perm('telecalling.registrations.approve', 'Approve or reject sign-ups', tc('admin')),
  perm('telecalling.leads.view_all', 'View every lead, not only their own', tc('supervisor')),
  perm('telecalling.leads.create', 'Add leads on the website', tc('supervisor')),
  perm('telecalling.leads.edit', 'Edit leads, status and notes on the website', tc('supervisor')),
  perm('telecalling.leads.assign', 'Assign a lead', tc('supervisor')),
  perm('telecalling.leads.bulk_assign', 'Assign leads in bulk', tc('manager')),
  perm('telecalling.leads.archive', 'Archive leads', tc('manager')),
  perm('telecalling.leads.delete', 'Delete leads', tc('admin')),
  perm('telecalling.calls.view_all', 'View every call, not only their own', tc('supervisor')),
  perm('telecalling.recordings.play', 'Play call recordings', tc('manager')),
  perm('telecalling.followups.view_all', 'View every follow-up', tc('supervisor')),
  perm('telecalling.followups.manage', 'Create, move and close follow-ups on the website', tc('supervisor')),
  perm('telecalling.reports.view', 'View reports', tc('supervisor')),
  perm('telecalling.reports.daily_email', 'Preview and send the daily report email', tc('admin')),
  perm('telecalling.imports.manage', 'Import leads from a spreadsheet', tc('manager')),
  perm('telecalling.imports.manage_all', 'Manage other people’s imports', tc('admin')),
  perm('telecalling.lead_sources.view', 'View lead sources', tc('supervisor')),
  perm('telecalling.settings.view', 'View settings', tc('manager')),
  perm('telecalling.settings.manage', 'Change settings and lead sources', tc('admin')),
  perm('telecalling.audit.view', 'View the audit log', tc('manager')),
  perm('telecalling.broadcast.send', 'Send a message to all telecallers', tc('manager')),

  /* --------------------------------------------- hrm: the HR pages (website) */
  perm('hrm.dashboard.view', 'View the HR dashboard', office('office_viewer')),
  perm('hrm.registrations.view', 'View HR sign-ups waiting for approval', office('office_viewer')),
  perm('hrm.registrations.approve', 'Approve, reject and switch HR sign-ups on or off', office('office_admin')),
  perm('hrm.employees.view', 'View employees', office('office_viewer')),
  perm('hrm.employees.create', 'Add employees', office('office_admin')),
  perm('hrm.employees.edit', 'Edit employee records', office('office_admin')),
  perm('hrm.employees.reset_password', 'Reset employee passwords', office('office_admin')),
  perm('hrm.employees.delete', 'Delete employees', office('office_admin')),
  perm('hrm.organisation.view', 'View departments and designations', office('office_viewer')),
  perm('hrm.organisation.manage', 'Manage departments and designations', office('office_admin')),
  perm('hrm.hierarchy.view', 'View reporting lines, department heads and stand-in approvers', office('office_viewer')),
  perm('hrm.hierarchy.manage', 'Name department heads and stand-in approvers', office('office_admin')),
  perm('hrm.workflows.view', 'View approval workflows', office('office_viewer')),
  perm('hrm.workflows.manage', 'Edit approval workflows and approval groups', office('office_admin')),
  perm('hrm.workflows.override', 'Decide any request at any stage, outside its workflow', office('office_admin')),
  perm('hrm.workplaces.view', 'View workplaces and shifts', office('office_viewer')),
  perm('hrm.workplaces.manage', 'Manage workplaces, shifts and assignments', office('office_admin')),
  perm('hrm.attendance.view', 'View attendance', office('office_viewer')),
  perm('hrm.attendance.edit', 'Correct attendance and review exceptions', office('office_admin')),
  perm('hrm.corrections.view', 'View attendance corrections', office('office_viewer')),
  perm('hrm.corrections.create', 'Raise an attendance correction for an employee', office('office_admin')),
  perm('hrm.corrections.approve', 'Approve or reject attendance corrections', office('office_admin')),
  perm('hrm.leave.view', 'View leave, balances and holidays', office('office_viewer')),
  perm('hrm.leave.create', 'Apply for leave, work from home or field work for an employee', office('office_admin')),
  perm('hrm.leave.approve', 'Approve, modify or reject leave', office('office_admin')),
  perm('hrm.leave.manage', 'Manage leave types, balances and holidays', office('office_admin')),
  perm('hrm.permission.view', 'View permission (hours off) requests', office('office_viewer')),
  perm('hrm.permission.create', 'Ask for permission (hours off) for an employee', office('office_admin')),
  perm('hrm.permission.approve', 'Approve or reject permission (hours off)', office('office_admin')),
  perm('hrm.requests.view', 'View HR requests', office('office_viewer')),
  perm('hrm.requests.create', 'Raise an HR request for an employee', office('office_admin')),
  perm('hrm.requests.manage', 'Answer and close HR requests', office('office_admin')),
  perm('hrm.requests.approve', 'Approve requests whose type has approval steps', office('office_admin')),
  perm('hrm.documents.view', 'View HR documents', office('office_viewer')),
  perm('hrm.documents.manage', 'Upload and remove HR documents', office('office_admin')),
  perm('hrm.notifications.broadcast', 'Send a notice to every employee', office('office_admin')),
  perm('hrm.payroll.view', 'View payroll', office('office_admin')),
  perm('hrm.payroll.manage', 'Prepare payroll: structures and pay periods', office('office_admin')),
  perm('hrm.payroll.approve', 'Approve a pay period', office('office_admin')),
  perm('hrm.reports.view', 'View HR reports', office('office_viewer')),
  perm('hrm.reports.payroll', 'View the payroll report', office('office_admin')),
  perm('hrm.audit.view', 'View the HR audit log', office('office_admin')),
  perm('hrm.settings.view', 'View HR settings', office('office_viewer')),
  perm('hrm.settings.manage', 'Change HR settings', office('office_admin')),

  /* ------------------------------------------------- hrm: the HR app (phone) */
  perm('hrm.team.manage', 'Decide their team’s requests in the HR app', hrApp('hr_manager')),
  perm('hrm.team.view_all', 'See every team in the HR app, not only their own', hrApp('hr_admin')),
];

export const PERMISSION_CODES = new Set(PERMISSIONS.map((permission) => permission.code));

export function appOf(code: string): RbacApp {
  return code.split('.')[0] as RbacApp;
}

/**
 * The roles an account has in an application when no administrator has chosen them:
 * the ones its profiles gave it before roles existed.
 */
export function defaultRoleCodes(
  app: RbacApp,
  profile: { telecallingRole: string | null; hrRole: string | null; hasWebsite: boolean },
): string[] {
  const tcRole = profile.telecallingRole;
  switch (app) {
    case 'telecalling':
      return tcRole && (TELECALLING_LADDER as readonly string[]).includes(tcRole) ? [tcRole] : [];
    case 'hrm': {
      const codes: string[] = [];
      if (profile.hrRole && (HR_APP_LADDER as readonly string[]).includes(profile.hrRole)) codes.push(profile.hrRole);
      if (tcRole === 'admin') codes.push('office_admin');
      else if (tcRole === 'manager' || tcRole === 'supervisor') codes.push('office_viewer');
      return codes;
    }
    case 'enquiries':
      return profile.hasWebsite ? ['website_staff'] : [];
    case 'platform':
      return tcRole === 'admin' ? ['administrator'] : [];
  }
}

/**
 * Today's ladder for a permission, for an actor built outside a request (no permission
 * set loaded): whether `role` is one of the built-in roles that hold it.
 */
export function legacyAllows(role: string, code: string): boolean {
  const permission = PERMISSIONS.find((entry) => entry.code === code);
  return Boolean(permission && permission.grants.includes(role));
}

/** The permissions whose holders can open each application's website pages. */
export const WEBSITE_ENTRY: Record<'telecalling' | 'hrm' | 'enquiries', readonly string[]> = {
  telecalling: PERMISSIONS.filter((p) => p.app === 'telecalling' && p.action.startsWith('view')).map((p) => p.code),
  hrm: PERMISSIONS.filter((p) => p.app === 'hrm' && p.action === 'view' && p.module !== 'team').map((p) => p.code),
  enquiries: ['enquiries.enquiries.view', 'enquiries.applications.view'],
};
