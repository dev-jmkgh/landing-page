import { Router } from 'express';
import { z } from 'zod';
import {
  requireActor,
  requireCsrfForCookieSession,
} from '../../../middleware/actor';
import { asyncHandler } from '../../../middleware/errorHandler';
import { validateBody, validateQuery } from '../../../middleware/validate';
import { badRequest, notFound } from '../../../utils/httpError';
import { clientIp } from '../../../utils/request';
import { recordAudit } from '../../telecalling/activity/activity.repository';
import { assignmentFor, historyFor, sessionEvidenceFor, summaryFor } from '../attendance/attendance.service';
import { calendarFor, companyToday, monthBounds } from '../calendar/calendar.service';
import { listHrUsers } from '../hr.repository';
import { getHrSettings, updateHrSettings } from '../settings/hrSettings';
import {
  attendancePage,
  countDirectReports,
  departmentNameTaken,
  designationNameTaken,
  findAccountState,
  findDepartment,
  findDesignation,
  findEmployee,
  insertDepartment,
  insertDesignation,
  listDepartments,
  listDesignations,
  updateDepartment,
  updateDesignation,
} from './people.repository';
import {
  attendanceDaysQuerySchema,
  departmentCreateSchema,
  departmentPatchSchema,
  designationCreateSchema,
  designationPatchSchema,
  directoryQuerySchema,
  employeeAttendanceQuerySchema,
  employeeCalendarQuerySchema,
  employeeCreateSchema,
  employeePasswordSchema,
  employeePatchSchema,
  settingsPatchSchema,
  type EmployeeCreateInput,
  type EmployeePasswordInput,
  type EmployeePatchInput,
} from './people.schema';
import { deleteEmployee, resetEmployeePassword } from './employeeAccount.service';
import { createEmployee, updateEmployee } from './people.service';
import { requirePermission } from '../../accounts/rbac.service';

/**
 * Employee records, departments, designations and HR settings — admin portal, mounted at `/api/admin/hr`.
 *
 * Authenticates as an ADMINISTRATOR (see the note at the top of `hrAdmin.routes.ts`).
 * Every route names its `hrm.*` permission (migration 043); writes add
 * `requireCsrfForCookieSession`. Every write is audited with
 * an `hr_`-prefixed entity type, so the HR audit trail can be read on its own.
 */
export const hrPeopleAdminRouter = Router();

hrPeopleAdminRouter.use(requireActor);

const idParam = z.coerce.number().int().positive();

function parseId(value: string | undefined): number {
  const result = idParam.safeParse(value);
  if (!result.success) throw notFound('Record not found.');
  return result.data;
}

/** Minimum role plus CSRF for a cookie session. Same chain the other admin routers use. */
const write = (permission: string) => [requirePermission(permission), requireCsrfForCookieSession];

/* -------------------------------------------------------------------------- */
/* Departments                                                                 */
/* -------------------------------------------------------------------------- */

hrPeopleAdminRouter.get(
  '/departments',
  requirePermission('hrm.organisation.view'),
  asyncHandler(async (_request, response) => {
    response.json({ success: true, items: await listDepartments() });
  }),
);

hrPeopleAdminRouter.post(
  '/departments',
  ...write('hrm.organisation.manage'),
  validateBody(departmentCreateSchema),
  asyncHandler(async (request, response) => {
    const input = request.body as z.infer<typeof departmentCreateSchema>;

    if (await departmentNameTaken(input.name, null)) {
      throw badRequest('A department with that name already exists.', {
        name: 'A department with that name already exists.',
      });
    }

    const id = await insertDepartment(input.name, input.code ?? null);

    await recordAudit({
      actor: request.actor!,
      action: 'hr_department_created',
      entityType: 'hr_department',
      entityId: id,
      summary: `Created department ${input.name}`,
      meta: { code: input.code ?? null },
      ipAddress: clientIp(request),
    });

    response.status(201).json({ success: true, department: await findDepartment(id) });
  }),
);

hrPeopleAdminRouter.patch(
  '/departments/:id',
  ...write('hrm.organisation.manage'),
  validateBody(departmentPatchSchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const input = request.body as z.infer<typeof departmentPatchSchema>;

    const before = await findDepartment(id);
    if (!before) throw notFound('Department not found.');

    if (input.name !== undefined && (await departmentNameTaken(input.name, id))) {
      throw badRequest('A department with that name already exists.', {
        name: 'A department with that name already exists.',
      });
    }

    await updateDepartment(id, input);
    const after = await findDepartment(id);

    await recordAudit({
      actor: request.actor!,
      action: 'hr_department_updated',
      entityType: 'hr_department',
      entityId: id,
      summary: `Updated department ${before.name}`,
      meta: {
        before: { name: before.name, code: before.code, isActive: before.isActive },
        after: { name: after?.name, code: after?.code, isActive: after?.isActive },
      },
      ipAddress: clientIp(request),
    });

    response.json({ success: true, department: after });
  }),
);

/* -------------------------------------------------------------------------- */
/* Designations                                                                */
/* -------------------------------------------------------------------------- */

hrPeopleAdminRouter.get(
  '/designations',
  requirePermission('hrm.organisation.view'),
  asyncHandler(async (_request, response) => {
    response.json({ success: true, items: await listDesignations() });
  }),
);

hrPeopleAdminRouter.post(
  '/designations',
  ...write('hrm.organisation.manage'),
  validateBody(designationCreateSchema),
  asyncHandler(async (request, response) => {
    const input = request.body as z.infer<typeof designationCreateSchema>;

    if (await designationNameTaken(input.name, null)) {
      throw badRequest('A designation with that name already exists.', {
        name: 'A designation with that name already exists.',
      });
    }

    const id = await insertDesignation(input.name);

    await recordAudit({
      actor: request.actor!,
      action: 'hr_designation_created',
      entityType: 'hr_designation',
      entityId: id,
      summary: `Created designation ${input.name}`,
      ipAddress: clientIp(request),
    });

    response.status(201).json({ success: true, designation: await findDesignation(id) });
  }),
);

hrPeopleAdminRouter.patch(
  '/designations/:id',
  ...write('hrm.organisation.manage'),
  validateBody(designationPatchSchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const input = request.body as z.infer<typeof designationPatchSchema>;

    const before = await findDesignation(id);
    if (!before) throw notFound('Designation not found.');

    if (input.name !== undefined && (await designationNameTaken(input.name, id))) {
      throw badRequest('A designation with that name already exists.', {
        name: 'A designation with that name already exists.',
      });
    }

    await updateDesignation(id, input);
    const after = await findDesignation(id);

    await recordAudit({
      actor: request.actor!,
      action: 'hr_designation_updated',
      entityType: 'hr_designation',
      entityId: id,
      summary: `Updated designation ${before.name}`,
      meta: {
        before: { name: before.name, isActive: before.isActive },
        after: { name: after?.name, isActive: after?.isActive },
      },
      ipAddress: clientIp(request),
    });

    response.json({ success: true, designation: after });
  }),
);

/* -------------------------------------------------------------------------- */
/* The employee directory                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The directory, one page at a time, alphabetical.
 *
 * Every approval state is included unless `approval` narrows it — the registrations
 * queue is the same population in a different order, and the directory is where an
 * administrator finds somebody whatever state their account is in.
 */
hrPeopleAdminRouter.get(
  '/employees',
  requirePermission('hrm.employees.view'),
  validateQuery(directoryQuerySchema),
  asyncHandler(async (_request, response) => {
    const filters = response.locals.query as z.infer<typeof directoryQuerySchema>;
    const result = await listHrUsers({ ...filters, sort: 'name' });
    response.json({ success: true, ...result });
  }),
);

hrPeopleAdminRouter.get(
  '/employees/:id',
  requirePermission('hrm.employees.view'),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const employee = await findEmployee(id);
    if (!employee) throw notFound('Employee not found.');
    response.json({ success: true, employee, directReports: await countDirectReports(id) });
  }),
);

/**
 * Creates an employee directly. ADMIN ONLY.
 *
 * The administrator is vouching for the person, so the account skips the signup path's
 * two gates — email confirmation and approval — and can sign in at once with the
 * password set here. That is the whole difference from signup; everything else (code
 * series, password rules, hashing) is shared with it.
 */
hrPeopleAdminRouter.post(
  '/employees',
  ...write('hrm.employees.create'),
  validateBody(employeeCreateSchema),
  asyncHandler(async (request, response) => {
    const input = request.body as EmployeeCreateInput;

    const { id, employeeCode, existingAccount } = await createEmployee(input, request.actor!.id);

    await recordAudit({
      actor: request.actor!,
      action: 'hr_employee_created',
      entityType: 'hr_user',
      entityId: id,
      summary: `Created HR employee ${input.name} (${employeeCode})`,
      meta: {
        existingAccount,
        role: input.role,
        departmentId: input.departmentId ?? null,
        designationId: input.designationId ?? null,
        managerId: input.managerId ?? null,
        joiningDate: input.joiningDate ?? null,
        employmentType: input.employmentType,
        employmentStatus: input.employmentStatus,
      },
      ipAddress: clientIp(request),
    });

    response.status(201).json({
      success: true,
      employee: await findEmployee(id),
      // They already used another JMK app: the password set here now opens all of them.
      existingAccount,
    });
  }),
);

/**
 * Edits an employee record. ADMIN ONLY.
 *
 * A ROLE change is written now but reaches the app at the employee's next token refresh:
 * the access token carries the role and stays valid for its remaining minutes. The
 * response says so in `notice`, so the administrator is not surprised that a new manager
 * cannot see their team for a few minutes.
 */
hrPeopleAdminRouter.patch(
  '/employees/:id',
  ...write('hrm.employees.edit'),
  validateBody(employeePatchSchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const input = request.body as EmployeePatchInput;

    const changes = await updateEmployee(id, input);
    const employee = await findEmployee(id);

    if (changes.length > 0) {
      await recordAudit({
        actor: request.actor!,
        action: 'hr_employee_updated',
        entityType: 'hr_user',
        entityId: id,
        summary: `Updated ${employee?.name ?? 'employee'} (${employee?.employeeCode ?? id}): ${changes
          .map((change) => change.field)
          .join(', ')}`,
        meta: {
          before: Object.fromEntries(changes.map((change) => [change.field, change.before])),
          after: Object.fromEntries(changes.map((change) => [change.field, change.after])),
        },
        ipAddress: clientIp(request),
      });
    }

    const roleChanged = changes.some((change) => change.field === 'role');

    response.json({
      success: true,
      employee,
      changed: changes.map((change) => change.field),
      notice: roleChanged
        ? 'The new role takes effect the next time their app refreshes its session, within a few minutes.'
        : null,
    });
  }),
);

/**
 * Sets a new password for an employee who cannot sign in. ADMIN ONLY.
 *
 * The administrator types or generates it and hands it over in person; it is never
 * emailed. The employee is signed out of the app on every phone. The password itself is
 * never logged or audited — only that it was reset, and how many sessions ended.
 */
hrPeopleAdminRouter.post(
  '/employees/:id/password',
  ...write('hrm.employees.reset_password'),
  validateBody(employeePasswordSchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const { password } = request.body as EmployeePasswordInput;

    const result = await resetEmployeePassword(id, password);

    await recordAudit({
      actor: request.actor!,
      action: 'hr_password_reset',
      entityType: 'hr_user',
      entityId: id,
      summary: `Reset the password of ${result.name} (${result.employeeCode})`,
      meta: { sessionsRevoked: result.sessionsRevoked },
      ipAddress: clientIp(request),
    });

    response.json({ success: true, sessionsRevoked: result.sessionsRevoked });
  }),
);

/**
 * Deletes an employee. ADMIN ONLY. A soft delete — see `deleteEmployee` for exactly
 * what it does. The response counts what it closed, so the confirmation can say so.
 * Deleting somebody already deleted answers 200 with `alreadyDeleted` and changes nothing.
 */
hrPeopleAdminRouter.delete(
  '/employees/:id',
  ...write('hrm.employees.delete'),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const result = await deleteEmployee(id, request.actor!.name);

    if (!result.alreadyDeleted) {
      await recordAudit({
        actor: request.actor!,
        action: 'hr_employee_deleted',
        entityType: 'hr_user',
        entityId: id,
        summary: `Deleted HR employee ${result.name} (${result.employeeCode})`,
        meta: {
          leaveCancelled: result.leaveCancelled,
          correctionsClosed: result.correctionsClosed,
          requestsClosed: result.requestsClosed,
          reportsUnassigned: result.reportsUnassigned,
          payslipsRemoved: result.payslipsRemoved,
          sessionsRevoked: result.sessionsRevoked,
        },
        ipAddress: clientIp(request),
      });
    }

    response.json({ success: true, ...result });
  }),
);

/* -------------------------------------------------------------------------- */
/* One employee's attendance                                                   */
/* -------------------------------------------------------------------------- */

/**
 * An employee's recorded days, newest first, a page at a time. Defaults to the current
 * month in the COMPANY's calendar.
 */
hrPeopleAdminRouter.get(
  '/employees/:id/attendance',
  requirePermission('hrm.employees.view'),
  validateQuery(employeeAttendanceQuerySchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const filters = response.locals.query as z.infer<typeof employeeAttendanceQuerySchema>;

    if (!(await findAccountState(id))) throw notFound('Employee not found.');

    const today = companyToday();
    const from = filters.from ?? `${today.slice(0, 7)}-01`;
    const to = filters.to ?? today;
    if (from > to) {
      throw badRequest('The start date must be on or before the end date.', {
        from: 'The start date must be on or before the end date.',
      });
    }

    const page = await attendancePage(id, from, to, filters);
    response.json({ success: true, from, to, ...page });
  }),
);

/** One month as a calendar — the same classification the employee sees in the app. */
hrPeopleAdminRouter.get(
  '/employees/:id/calendar',
  requirePermission('hrm.employees.view'),
  validateQuery(employeeCalendarQuerySchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const { month } = response.locals.query as z.infer<typeof employeeCalendarQuerySchema>;

    if (!(await findAccountState(id))) throw notFound('Employee not found.');

    const period = month ?? companyToday().slice(0, 7);
    const { start, end } = monthBounds(period);
    const days = await calendarFor(id, start, end, { includePending: true });
    response.json({ success: true, month: period, days });
  }),
);

/**
 * One employee's days for the attendance view — a month for the calendar, or a range (the
 * week the table and punch views show): every date as the classifier sees it, each with
 * its recorded day beside it, the period's totals, and the shift they are on now.
 *
 * The calendar alone cannot draw a punch timeline (it carries first in and last out, not
 * the sessions), and the paged attendance list cannot draw a calendar (a day with no row
 * is invisible there). The period is at most 31 days, so both are read whole: a bounded
 * aggregate the size of a calendar month, in five queries however many days have punches.
 *
 * Each session carries its EVIDENCE (`sessionEvidenceFor`): where each punch was made, how
 * accurate the fix was, how far from the site, and the matched site's name — what the
 * day drawer shows beside each check-in and check-out.
 *
 * `shift` is the CURRENT assignment, for the timeline's shift band on days with no record.
 * A recorded day carries its own shift snapshot (`record.shiftStartsAt`), which wins.
 */
hrPeopleAdminRouter.get(
  '/employees/:id/attendance-days',
  requirePermission('hrm.employees.view'),
  validateQuery(attendanceDaysQuerySchema),
  asyncHandler(async (request, response) => {
    const id = parseId(request.params.id);
    const filters = response.locals.query as z.infer<typeof attendanceDaysQuerySchema>;

    if (!(await findAccountState(id))) throw notFound('Employee not found.');

    const month = filters.from ? null : (filters.month ?? companyToday().slice(0, 7));
    const { start, end } = month ? monthBounds(month) : { start: filters.from!, end: filters.to! };

    const [days, recorded, summary, assignment] = await Promise.all([
      calendarFor(id, start, end, { includePending: true }),
      historyFor(id, start, end),
      summaryFor(id, start, end),
      assignmentFor(id),
    ]);
    const evidence = await sessionEvidenceFor(
      recorded.map((day) => day.id).filter((dayId): dayId is number => dayId !== null),
    );

    const byDate = new Map(
      recorded.map((day) => [
        day.workDate,
        { ...day, sessions: day.sessions.map((session) => ({ ...session, ...evidence.get(session.id) })) },
      ]),
    );
    const shift = assignment.shift;

    response.json({
      success: true,
      month,
      from: start,
      to: end,
      shift: shift
        ? { name: shift.name, startsAt: shift.startsAt, endsAt: shift.endsAt, breakMinutes: shift.breakMinutes }
        : null,
      summary,
      days: days.map((day) => ({ ...day, record: byDate.get(day.date) ?? null })),
    });
  }),
);

/* -------------------------------------------------------------------------- */
/* HR settings                                                                 */
/* -------------------------------------------------------------------------- */

hrPeopleAdminRouter.get(
  '/settings',
  requirePermission('hrm.settings.view'),
  asyncHandler(async (_request, response) => {
    response.json({ success: true, settings: await getHrSettings() });
  }),
);

/**
 * Company-wide HR policy. ADMIN ONLY.
 *
 * These two values change how every past and future day is classified — payroll's loss
 * of pay included — so the audit row carries the before and after in full.
 */
hrPeopleAdminRouter.patch(
  '/settings',
  ...write('hrm.settings.manage'),
  validateBody(settingsPatchSchema),
  asyncHandler(async (request, response) => {
    const input = request.body as z.infer<typeof settingsPatchSchema>;

    const before = await getHrSettings();
    const after = await updateHrSettings(input, request.actor!.id);

    await recordAudit({
      actor: request.actor!,
      action: 'hr_settings_updated',
      entityType: 'hr_settings',
      summary: `Updated HR settings: ${Object.keys(input)
        .filter((key) => input[key as keyof typeof input] !== undefined)
        .join(', ')}`,
      meta: { before, after },
      ipAddress: clientIp(request),
    });

    response.json({ success: true, settings: after });
  }),
);
