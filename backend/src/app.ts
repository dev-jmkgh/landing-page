import compression from 'compression';
import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import { config } from './config/env';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { requireActor, requireApp, requireOfficeActor } from './middleware/actor';
import { globalLimiter } from './middleware/rateLimit';
import { corsMiddleware, securityHeaders } from './middleware/security';
import { accountAuthRouter, accountsAdminRouter, rolesAdminRouter } from './modules/accounts/accounts.routes';
import { adminRouter } from './modules/admin/admin.routes';
import { applicationRouter } from './modules/applications/application.routes';
import { diagnosticsRouter } from './modules/diagnostics/diagnostics.routes';
import { enquiryRouter } from './modules/enquiries/enquiry.routes';
import { hrAdminRouter } from './modules/hr/hrAdmin.routes';
import { hrAuthRouter } from './modules/hr/hrAuth.routes';
import { hrAttendanceRouter } from './modules/hr/attendance/attendance.routes';
import { hrAttendanceAdminRouter } from './modules/hr/attendance/attendanceAdmin.routes';
import { hrFilesRouter } from './modules/hr/files/hrFileLinks';
import { hrLeaveRouter } from './modules/hr/leave/leave.routes';
import { hrLeaveAdminRouter } from './modules/hr/leave/leaveAdmin.routes';
import { hrNotificationsRouter } from './modules/hr/notifications/notifications.routes';
import { hrOnBehalfAdminRouter } from './modules/hr/onBehalfAdmin.routes';
import { hrHierarchyAdminRouter } from './modules/hr/hierarchy/hierarchyAdmin.routes';
import { approvalsRouter } from './modules/hr/workflow/approvals.routes';
import { hrWorkflowAdminRouter } from './modules/hr/workflow/workflowAdmin.routes';
import { hrPermissionRouter } from './modules/hr/permission/permission.routes';
import { hrPermissionAdminRouter } from './modules/hr/permission/permissionAdmin.routes';
import { hrPayrollAdminRouter } from './modules/hr/payroll/payrollAdmin.routes';
import { hrPayslipsRouter } from './modules/hr/payroll/payslips.routes';
import { hrPeopleAdminRouter } from './modules/hr/people/peopleAdmin.routes';
import { hrDashboardRouter } from './modules/hr/reports/dashboard.routes';
import { hrReportsAdminRouter } from './modules/hr/reports/reportsAdmin.routes';
import { hrDocumentsRouter } from './modules/hr/requests/documents.routes';
import { hrRequestsRouter } from './modules/hr/requests/requests.routes';
import { hrRequestsAdminRouter } from './modules/hr/requests/requestsAdmin.routes';
import { hrTeamRouter } from './modules/hr/team/team.routes';
import { stockbotRouter } from './modules/stockbot/stockbot.routes';
import { telecallingAdminRouter } from './modules/telecalling/admin.routes';
import { mobileRouter } from './modules/telecalling/mobile.routes';
import { logger } from './utils/logger';

/**
 * Express application wiring. Kept separate from `server.ts` so the app can be imported
 * by tests or a different runtime host without opening a port.
 */
export function createApp(): Express {
  const app = express();

  // Behind Hostinger/Nginx/Cloudflare, req.ip must come from X-Forwarded-For.
  app.set('trust proxy', config.trustProxy ? 1 : false);
  app.disable('x-powered-by');

  app.use(securityHeaders);
  app.use(corsMiddleware);
  app.use(compression());
  app.use(cookieParser());

  // Request bodies are small by design; multipart uploads are handled by multer.
  app.use(express.json({ limit: '32kb' }));
  app.use(express.urlencoded({ extended: false, limit: '32kb' }));

  if (!config.isProduction) {
    app.use((request, _response, next) => {
      logger.debug(`${request.method} ${request.originalUrl}`);
      next();
    });
  }

  app.use('/api', globalLimiter);

  app.get('/api/health', (_request, response) => {
    response.json({
      status: 'ok',
      service: 'jmk-api',
      environment: config.env,
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/diagnostics', diagnosticsRouter);
  // Forgotten passwords, for every JMK app (the password is the account's).
  app.use('/api/auth', accountAuthRouter);
  // Application access management: which JMK apps each account may open.
  app.use('/api/admin/accounts', accountsAdminRouter);
  // Roles and permissions (migration 043).
  app.use('/api/admin/roles', rolesAdminRouter);
  app.use('/api/enquiries', enquiryRouter);
  app.use('/api/applications', applicationRouter);
  // The careers form posts to /api/careers/apply, which reads better from the client
  // and matches the page it comes from. Same router, so there is one implementation.
  app.use('/api/careers', applicationRouter);
  app.use('/api/admin', adminRouter);

  /**
   * Telecalling.
   *
   * Two mounts over one set of services, because the two clients differ in ways that
   * would otherwise become branches inside shared handlers: the mobile app carries a
   * Bearer token and is confined to the signed-in employee's own records, while the
   * admin app carries a cookie session plus CSRF and sees the whole floor.
   *
   * `/api/admin/telecalling` sits under the admin prefix but is a separate router from
   * `adminRouter` — that one authenticates a website operator who reads enquiries, this
   * one authenticates an employee in the telecalling org chart, with a role and lead
   * ownership. The two identities are related but not the same, and conflating them
   * would give every website admin a telecaller's lead list.
   */
  app.use('/api/mobile', mobileRouter);
  // Application access (migration 042): the telecalling pages need the Telecalling app.
  // The phone app's token is checked inside `requireActor` itself.
  app.use('/api/admin/telecalling', requireActor, requireApp('telecalling'), telecallingAdminRouter);

  /**
   * HR.
   *
   * A THIRD product, not a section of telecalling. It has its own account table, its
   * own sessions, its own email-verification codes and its own JWT audience — see
   * migration 017. The two apps serve overlapping PEOPLE, so a telecaller who also
   * needs payslips holds a row in each table; what they must not share is a password,
   * an approval decision or an active flag.
   *
   * `/api/hr` is the app, Bearer-only. `/api/admin/hr` is the approvals queue, and sits
   * under the admin prefix because one set of administrators manages both products —
   * that direction of access was never what the separation forbade.
   */
  app.use('/api/hr/auth', hrAuthRouter);
  app.use('/api/hr/attendance', hrAttendanceRouter);
  app.use('/api/hr/leave', hrLeaveRouter);
  // Permission: a few hours off within a working day (migration 044).
  app.use('/api/hr/permissions', hrPermissionRouter);
  app.use('/api/hr/team', hrTeamRouter);
  app.use('/api/hr/requests', hrRequestsRouter);
  app.use('/api/hr/documents', hrDocumentsRouter);
  app.use('/api/hr/notifications', hrNotificationsRouter);
  app.use('/api/hr/payslips', hrPayslipsRouter);
  app.use('/api/hr/dashboard', hrDashboardRouter);
  /*
   * Download links. NOT behind the HR actor: the short-lived token in the path is the
   * credential, because the phone's browser that follows it cannot send our header.
   */
  app.use('/api/hr/files', hrFilesRouter);

  /*
   * The approval inbox (phase 6), for everyone who approves: the HR app's token, HR
   * self-service on the website, and the HR office — one inbox, decided one way.
   */
  app.use('/api/approvals', approvalsRouter);

  /*
   * Two routers at one prefix, in declaration order. Express tries each in turn, so
   * `hrAdminRouter` answers the account routes and anything it does not match falls
   * through to the attendance one. Splitting by subject keeps each file about one
   * thing; sharing the prefix keeps the URL space describing the product rather than
   * the file layout.
   */
  // Application access (migration 042): every HR admin route needs HR Management. HR staff
  // with no telecalling profile act as their HR profile here (phase 7).
  app.use('/api/admin/hr', requireOfficeActor, requireApp('hrm'));
  app.use('/api/admin/hr', hrAdminRouter);
  // Reporting lines, department heads and stand-ins (phase 5); approval workflows (phase 6).
  app.use('/api/admin/hr', hrHierarchyAdminRouter);
  app.use('/api/admin/hr', hrWorkflowAdminRouter);
  app.use('/api/admin/hr', hrAttendanceAdminRouter);
  app.use('/api/admin/hr', hrPeopleAdminRouter);
  app.use('/api/admin/hr', hrLeaveAdminRouter);
  app.use('/api/admin/hr', hrPermissionAdminRouter);
  app.use('/api/admin/hr', hrOnBehalfAdminRouter);
  app.use('/api/admin/hr', hrRequestsAdminRouter);
  app.use('/api/admin/hr', hrPayrollAdminRouter);
  app.use('/api/admin/hr', hrReportsAdminRouter);

  /*
   * The breakout bot's status page for the trader, who has no account here: the secret
   * in the path is the credential (see stockbot.routes.ts). Read-only HTML.
   */
  app.use('/api/stockbot', stockbotRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
