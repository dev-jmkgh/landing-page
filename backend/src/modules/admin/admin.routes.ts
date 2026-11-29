import fs from 'node:fs';
import { Router } from 'express';
import { z } from 'zod';
import { requireApp } from '../../middleware/actor';
import { requireAuth, requireCsrf } from '../../middleware/auth';
import { asyncHandler } from '../../middleware/errorHandler';
import { administration, GATE_MESSAGES, gateAccount, hrSelfService, websiteApps } from '../accounts/access.service';
import { allPermissionsFor, requirePermission } from '../accounts/rbac.service';
import { loginLimiter } from '../../middleware/rateLimit';
import { createDownloadUrl, openResume, supportsPresignedUpload } from '../../services/storage';
import { validateBody, validateQuery } from '../../middleware/validate';
import { HttpError, notFound, unauthorized } from '../../utils/httpError';
import { logger } from '../../utils/logger';
import { clientIp } from '../../utils/request';
import {
  findApplication,
  listApplications,
  updateApplicationStatus,
} from '../applications/application.repository';
import { listEnquiries, updateEnquiryStatus } from '../enquiries/enquiry.repository';
import { listQuerySchema, statusUpdateSchema, type ListQuery } from '../enquiries/enquiry.schema';
import { applicationStatusUpdateSchema } from '../applications/application.schema';
import {
  authenticate,
  authenticateAccount,
  clearSessionCookies,
  createSession,
  setSessionCookies,
} from './auth.service';

export const adminRouter = Router();

/* -------------------------------------------------------------------------- */
/* Authentication                                                              */
/* -------------------------------------------------------------------------- */

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email address.').max(190),
  password: z.string().min(1, 'Enter your password.').max(200),
});

adminRouter.post(
  '/auth/login',
  loginLimiter,
  validateBody(loginSchema),
  asyncHandler(async (request, response) => {
    const { email, password } = request.body as z.infer<typeof loginSchema>;

    /*
     * A website profile or the root administrator first, exactly as before; then any JMK
     * account (phase 7) — the website shows what that account can open, HR self-service
     * included.
     */
    const profileIdentity = await authenticate(email, password);
    const identity = profileIdentity ?? (await authenticateAccount(email, password));

    if (!identity) {
      logger.warn('Failed admin sign-in attempt', { ip: clientIp(request) });
      // Same message whichever factor was wrong — no account enumeration.
      throw unauthorized('Incorrect email or password.');
    }

    // The password was right; a switched-off account is told so (migration 042).
    if (identity.accountId !== null) {
      const gate = await gateAccount(identity.accountId, null);
      if (!gate.ok) {
        const { code, message } = GATE_MESSAGES[gate.reason];
        throw new HttpError(403, message, { code });
      }
    }

    /*
     * Signed in by account alone, with nothing here to open — a telecaller, say. Told where
     * their work is instead of landing on an empty page. Only once the password is proved,
     * so a guesser learns nothing they could not learn by signing in to the app.
     */
    if (!profileIdentity && (await websiteApps(identity.email)).length === 0 && !(await hrSelfService(identity.email))) {
      logger.info('Account with nothing on the website signed in there', { ip: clientIp(request) });
      throw new HttpError(403, 'There is nothing for this account on the website. Use the JMK app on your phone.', {
        code: 'no_website_access',
      });
    }

    const { token, csrf } = createSession(identity);
    setSessionCookies(response, token, csrf);

    logger.info('Admin signed in', { email: identity.email, ip: clientIp(request) });

    // The CSRF token is returned in the body as well as the cookie. The admin UI is
    // served from www.jmkglobalholdings.com while this API answers on
    // api.jmkglobalholdings.com, and a cookie set here is host-only — the www page
    // cannot read it back out of document.cookie. Handing the token over in the
    // response keeps the double-submit check working across that split. Reading it
    // requires a successful same-origin-permitted response, which CORS denies to any
    // other site, so this does not weaken the protection.
    response.json({ success: true, email: identity.email, csrfToken: csrf });
  }),
);

adminRouter.post(
  '/auth/logout',
  requireAuth,
  requireCsrf,
  asyncHandler(async (request, response) => {
    clearSessionCookies(response);
    logger.info('Admin signed out', { email: request.admin?.email });
    response.json({ success: true });
  }),
);

adminRouter.get(
  '/auth/session',
  requireAuth,
  asyncHandler(async (request, response) => {
    // Returned here too so a page reload can recover the token without signing in again.
    // `apps`: the applications this person can open here, for the app switcher and sidebar.
    // `canManageAccess` / `canManageRoles`: whether the Administration pages are theirs.
    // `permissions`: every permission they hold, so the sidebar shows only what they can
    // open. The server still checks every request; this only spares them dead ends.
    const email = request.admin!.email;
    response.json({
      success: true,
      email,
      csrfToken: request.admin?.csrf,
      apps: await websiteApps(email),
      ...(await administration(email)),
      permissions: await allPermissionsFor(request.accountId ?? null),
      // HR self-service (phase 7): the person's own HR profile, if any — the "My HR" pages,
      // which call the HR app's endpoints with this session.
      selfService: { hr: await hrSelfService(email) },
    });
  }),
);

/* -------------------------------------------------------------------------- */
/* Records                                                                     */
/* -------------------------------------------------------------------------- */

const idParamSchema = z.coerce.number().int().positive();

function parseId(value: string | undefined): number {
  const result = idParamSchema.safeParse(value);
  if (!result.success) throw notFound('Record not found.');
  return result.data;
}

adminRouter.get(
  '/enquiries',
  requireAuth,
  requireApp('enquiries'),
  requirePermission('enquiries.enquiries.view'),
  validateQuery(listQuerySchema),
  asyncHandler(async (_request, response) => {
    const result = await listEnquiries(response.locals.query as ListQuery);
    response.json(result);
  }),
);

adminRouter.patch(
  '/enquiries/:id/status',
  requireAuth,
  requireApp('enquiries'),
  requirePermission('enquiries.enquiries.edit'),
  requireCsrf,
  validateBody(statusUpdateSchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const { status } = request.body as z.infer<typeof statusUpdateSchema>;

    const updated = await updateEnquiryStatus(id, status);
    if (!updated) throw notFound('Enquiry not found.');

    logger.info('Enquiry status changed', {
      reference: updated.reference,
      status,
      by: request.admin?.email,
    });
    response.json(updated);
  }),
);

adminRouter.get(
  '/applications',
  requireAuth,
  requireApp('enquiries'),
  requirePermission('enquiries.applications.view'),
  validateQuery(listQuerySchema),
  asyncHandler(async (_request, response) => {
    const result = await listApplications(response.locals.query as ListQuery);
    response.json(result);
  }),
);

adminRouter.patch(
  '/applications/:id/status',
  requireAuth,
  requireApp('enquiries'),
  requirePermission('enquiries.applications.edit'),
  requireCsrf,
  validateBody(applicationStatusUpdateSchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const { status } = request.body as z.infer<typeof applicationStatusUpdateSchema>;

    const updated = await updateApplicationStatus(id, status);
    if (!updated) throw notFound('Application not found.');

    logger.info('Application status changed', {
      reference: updated.reference,
      status,
      by: request.admin?.email,
    });
    response.json(updated);
  }),
);

/**
 * GET /api/admin/applications/:id/resume
 *
 * Resumes live outside the web root, so this authenticated route is the only way to
 * read one. The stored name is resolved through `resolveStoredFile`, which refuses any
 * path that escapes the upload directory.
 */
adminRouter.get(
  '/applications/:id/resume',
  requireAuth,
  requireApp('enquiries'),
  requirePermission('enquiries.applications.view'),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);

    const application = await findApplication(id);
    if (!application) throw notFound('Application not found.');
    if (!application.resumeFilename) throw notFound('No resume was attached to this application.');

    const downloadName = application.resumeOriginalName ?? `${application.reference}-resume`;

    /**
     * On S3 the browser is redirected to a short-lived presigned URL rather than the
     * bytes being proxied through this process. That keeps a five-megabyte download off
     * the API's event loop, and the URL is signed for sixty seconds — long enough for
     * the redirect the browser is already following, not long enough to be worth
     * passing on.
     */
    if (supportsPresignedUpload()) {
      const url = await createDownloadUrl(application.resumeFilename, downloadName);
      response.redirect(302, url);
      return;
    }

    const opened = await openResume(application.resumeFilename);
    if (!opened) {
      logger.warn('Resume file missing from storage', {
        reference: application.reference,
        filename: application.resumeFilename,
      });
      throw notFound('The resume file is no longer available.');
    }

    response.setHeader('Content-Type', application.resumeMime ?? 'application/octet-stream');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Disposition', `attachment; filename="${downloadName.replace(/["]/g, '')}"`);
    opened.stream.pipe(response);
  }),
);
