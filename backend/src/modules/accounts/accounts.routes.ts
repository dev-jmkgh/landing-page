import { Router } from 'express';
import { z } from 'zod';
import { requireActor, requireCsrfForCookieSession } from '../../middleware/actor';
import { asyncHandler } from '../../middleware/errorHandler';
import { passwordResetLimiter, passwordResetRequestLimiter } from '../../middleware/rateLimit';
import { validateBody, validateQuery } from '../../middleware/validate';
import { badRequest, conflict, notFound } from '../../utils/httpError';
import { clientIp } from '../../utils/request';
import { recordAudit } from '../telecalling/activity/activity.repository';
import {
  APP_CODES,
  findAccountSummary,
  listAccounts,
  setAccountStatus,
  setAppAccess,
  signOutEverywhere,
  type AppCode,
} from './access.service';
import { requestPasswordReset, resetPasswordWithCode } from './passwordReset.service';
import { RBAC_APPS, type RbacApp } from './rbac.catalogue';
import {
  accountRoles,
  catalogue,
  createRole,
  deleteRole,
  findRole,
  listRoles,
  requirePermission,
  setAccountRoles,
  updateRole,
  type RoleInput,
} from './rbac.service';

/* -------------------------------------------------------------------------- */
/* Forgotten passwords — public, for every JMK app                             */
/* -------------------------------------------------------------------------- */

/**
 * Mounted at `/api/auth`. The website, the telecaller app and the HR app all call these
 * two endpoints: the password is the account's, so there is one way to reset it.
 */
export const accountAuthRouter = Router();

const emailField = z
  .string({ required_error: 'Enter your email address.' })
  .trim()
  .toLowerCase()
  .email('Enter a valid email address.')
  .max(190);

const forgotSchema = z.object({ email: emailField });

const resetSchema = z.object({
  email: emailField,
  code: z
    .string({ required_error: 'Enter the 6-digit code.' })
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code from the email.'),
  password: z
    .string({ required_error: 'Choose a new password.' })
    .min(12, 'Use at least 12 characters.')
    .max(200),
});

accountAuthRouter.post(
  '/password/forgot',
  passwordResetRequestLimiter,
  validateBody(forgotSchema),
  asyncHandler(async (request, response) => {
    const { email } = request.body as z.infer<typeof forgotSchema>;
    await requestPasswordReset(email, clientIp(request));
    // The same answer for every address, so this cannot tell anyone who has an account.
    response.json({
      success: true,
      message: 'If that email has a JMK account, we have sent a 6-digit code to it. It expires in 10 minutes.',
    });
  }),
);

accountAuthRouter.post(
  '/password/reset',
  passwordResetLimiter,
  validateBody(resetSchema),
  asyncHandler(async (request, response) => {
    const { email, code, password } = request.body as z.infer<typeof resetSchema>;
    const outcome = await resetPasswordWithCode(email, code, password);

    if (!outcome.ok) {
      throw badRequest('That code is not right, or it has expired. Check the email, or ask for a new code.', {
        code: 'That code is not right, or it has expired.',
      });
    }

    await recordAudit({
      actor: null,
      action: 'account_password_reset',
      entityType: 'account',
      entityId: outcome.accountId,
      summary: 'Password reset with an emailed code',
      meta: { sessionsRevoked: outcome.sessionsRevoked },
      ipAddress: clientIp(request),
    });

    response.json({
      success: true,
      message: 'Your password has been changed. Sign in with your new password.',
    });
  }),
);

/* -------------------------------------------------------------------------- */
/* Application access — administration                                         */
/* -------------------------------------------------------------------------- */

/**
 * Mounted at `/api/admin/accounts`. Access needs `platform.access.manage`; an account's
 * roles need `platform.roles.manage` (migration 043) — by default, telecalling admins.
 */
export const accountsAdminRouter = Router();

accountsAdminRouter.use(requireActor);

const read = (permission = 'platform.access.manage') => [requirePermission(permission)];
const write = (permission = 'platform.access.manage') => [requirePermission(permission), requireCsrfForCookieSession];

const idParam = z.coerce.number().int().positive();
function parseId(value: string | undefined): number {
  const parsed = idParam.safeParse(value);
  if (!parsed.success) throw notFound('Account not found.');
  return parsed.data;
}

function parseApp(value: string | undefined): AppCode {
  if (!value || !(APP_CODES as readonly string[]).includes(value)) throw notFound('Application not found.');
  return value as AppCode;
}

const listSchema = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(25),
});

accountsAdminRouter.get(
  '/',
  ...read(),
  validateQuery(listSchema),
  asyncHandler(async (_request, response) => {
    const filters = response.locals.query as z.infer<typeof listSchema>;
    response.json({ success: true, ...(await listAccounts({ ...filters, q: filters.q || undefined })) });
  }),
);

accountsAdminRouter.get(
  '/:id',
  ...read(),
  asyncHandler(async (request, response) => {
    const account = await findAccountSummary(parseId(request.params.id));
    if (!account) throw notFound('Account not found.');
    response.json({ success: true, account });
  }),
);

const APP_NAMES: Record<AppCode, string> = {
  hrm: 'HR Management',
  telecalling: 'Telecalling',
  enquiries: 'Website enquiries',
};

accountsAdminRouter.put(
  '/:id/access/:app',
  ...write(),
  validateBody(z.object({ enabled: z.boolean() })),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const app = parseApp(request.params.app);
    const { enabled } = request.body as { enabled: boolean };

    const result = await setAppAccess(id, app, enabled, {
      name: request.actor!.name,
      accountId: request.accountId ?? null,
    });

    await recordAudit({
      actor: request.actor!,
      action: enabled ? 'app_access_granted' : 'app_access_revoked',
      entityType: 'account',
      entityId: id,
      summary: `${enabled ? 'Switched on' : 'Switched off'} ${APP_NAMES[app]} for ${result.summary.name} (${result.summary.email})`,
      meta: { app, enabled, sessionsRevoked: result.sessionsRevoked },
      ipAddress: clientIp(request),
    });

    response.json({ success: true, account: result.summary, sessionsRevoked: result.sessionsRevoked });
  }),
);

accountsAdminRouter.put(
  '/:id/status',
  ...write(),
  validateBody(z.object({ active: z.boolean() })),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const { active } = request.body as { active: boolean };

    const result = await setAccountStatus(id, active, { accountId: request.accountId ?? null });

    await recordAudit({
      actor: request.actor!,
      action: active ? 'account_enabled' : 'account_disabled',
      entityType: 'account',
      entityId: id,
      summary: `${active ? 'Switched on' : 'Switched off'} the JMK account of ${result.summary.name} (${result.summary.email})`,
      meta: { sessionsRevoked: result.sessionsRevoked },
      ipAddress: clientIp(request),
    });

    response.json({ success: true, account: result.summary, sessionsRevoked: result.sessionsRevoked });
  }),
);

accountsAdminRouter.post(
  '/:id/sign-out',
  ...write(),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const sessionsRevoked = await signOutEverywhere(id);
    const account = await findAccountSummary(id);

    await recordAudit({
      actor: request.actor!,
      action: 'account_signed_out',
      entityType: 'account',
      entityId: id,
      summary: `Signed ${account?.name ?? 'an account'} out on every device`,
      meta: { sessionsRevoked },
      ipAddress: clientIp(request),
    });

    response.json({ success: true, account, sessionsRevoked });
  }),
);

/* -------------------------------------------------------------------------- */
/* An account's roles                                                          */
/* -------------------------------------------------------------------------- */

function parseRbacApp(value: string | undefined): RbacApp {
  if (!value || !(RBAC_APPS as readonly string[]).includes(value)) throw notFound('Application not found.');
  return value as RbacApp;
}

accountsAdminRouter.get(
  '/:id/roles',
  ...read('platform.roles.manage'),
  asyncHandler(async (request, response) => {
    response.json({ success: true, roles: await accountRoles(parseId(request.params.id)) });
  }),
);

/**
 * Sets an account's roles in one app, or `roleIds: null` to go back to the roles its
 * profiles give it. Nobody changes their own roles.
 */
accountsAdminRouter.put(
  '/:id/roles/:app',
  ...write('platform.roles.manage'),
  validateBody(z.object({ roleIds: z.array(z.number().int().positive()).max(20).nullable() })),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const app = parseRbacApp(request.params.app);
    const { roleIds } = request.body as { roleIds: number[] | null };
    if (request.accountId === id) {
      throw conflict('You cannot change your own roles. Ask another administrator.', 'own_account');
    }
    const account = await findAccountSummary(id);
    if (!account) throw notFound('Account not found.');

    const result = await setAccountRoles(id, app, roleIds, request.actor!.name);
    const names = (await listRoles(app)).filter((role) => result.roleIds.includes(role.id)).map((role) => role.name);

    await recordAudit({
      actor: request.actor!,
      action: 'account_roles_changed',
      entityType: 'account',
      entityId: id,
      summary: `${account.name}'s ${app} roles: ${roleIds === null ? `back to the default (${names.join(', ') || 'none'})` : names.join(', ')}`,
      meta: { app, roleIds: result.roleIds, explicit: result.explicit },
      ipAddress: clientIp(request),
    });

    response.json({ success: true, roles: result });
  }),
);

/* -------------------------------------------------------------------------- */
/* Roles — mounted at `/api/admin/roles`                                       */
/* -------------------------------------------------------------------------- */

export const rolesAdminRouter = Router();

rolesAdminRouter.use(requireActor, requirePermission('platform.roles.manage'));

const roleBody = z.object({
  name: z.string().trim().min(2, 'Give the role a name.').max(80),
  description: z.string().trim().max(255).nullish(),
  legacyRole: z.string().trim().max(40).nullish(),
  permissions: z.array(z.string().max(80)).max(200),
  includes: z.array(z.number().int().positive()).max(20).default([]),
  isActive: z.boolean().optional(),
});

const toInput = (body: z.infer<typeof roleBody>): RoleInput => ({
  name: body.name,
  description: body.description || null,
  legacyRole: body.legacyRole || null,
  permissions: body.permissions,
  includes: body.includes,
  isActive: body.isActive,
});

rolesAdminRouter.get(
  '/catalogue',
  asyncHandler(async (_request, response) => {
    response.json({ success: true, apps: RBAC_APPS, permissions: catalogue() });
  }),
);

rolesAdminRouter.get(
  '/',
  validateQuery(z.object({ app: z.enum(RBAC_APPS).optional() })),
  asyncHandler(async (_request, response) => {
    const { app } = response.locals.query as { app?: RbacApp };
    response.json({ success: true, roles: await listRoles(app) });
  }),
);

rolesAdminRouter.post(
  '/',
  requireCsrfForCookieSession,
  validateBody(roleBody.extend({ app: z.enum(RBAC_APPS) })),
  asyncHandler(async (request, response) => {
    const body = request.body as z.infer<typeof roleBody> & { app: RbacApp };
    const role = await createRole(body.app, toInput(body), request.actor!.name);
    await recordAudit({
      actor: request.actor!,
      action: 'role_created',
      entityType: 'role',
      entityId: role.id,
      summary: `Created the ${body.app} role ${role.name} (${role.permissions.length} permissions)`,
      meta: { permissions: role.permissions, includes: role.includes, legacyRole: role.legacyRole },
      ipAddress: clientIp(request),
    });
    response.status(201).json({ success: true, role });
  }),
);

rolesAdminRouter.patch(
  '/:id',
  requireCsrfForCookieSession,
  validateBody(roleBody),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const before = await findRole(id);
    const role = await updateRole(id, toInput(request.body as z.infer<typeof roleBody>));
    const added = role.permissions.filter((code) => !before?.permissions.includes(code));
    const removed = (before?.permissions ?? []).filter((code) => !role.permissions.includes(code));
    await recordAudit({
      actor: request.actor!,
      action: 'role_updated',
      entityType: 'role',
      entityId: id,
      summary: `Changed the ${role.app} role ${role.name}: +${added.length} / −${removed.length} permissions`,
      meta: { added, removed, includes: role.includes, isActive: role.isActive },
      ipAddress: clientIp(request),
    });
    response.json({ success: true, role });
  }),
);

rolesAdminRouter.delete(
  '/:id',
  requireCsrfForCookieSession,
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const { role, unassigned } = await deleteRole(id);
    await recordAudit({
      actor: request.actor!,
      action: 'role_deleted',
      entityType: 'role',
      entityId: id,
      summary: `Deleted the ${role.app} role ${role.name}${unassigned ? `, taking it from ${unassigned} account(s)` : ''}`,
      meta: { unassigned },
      ipAddress: clientIp(request),
    });
    response.json({ success: true, unassigned });
  }),
);
