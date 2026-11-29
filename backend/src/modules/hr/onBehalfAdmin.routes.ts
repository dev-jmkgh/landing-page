import { Router } from 'express';
import { z } from 'zod';
import { requireActor } from '../../middleware/actor';
import { asyncHandler } from '../../middleware/errorHandler';
import { validateQuery } from '../../middleware/validate';
import { query, queryOne, type RowDataPacket, type SqlParam } from '../../db/pool';
import { requirePermission } from '../accounts/rbac.service';
import { pageQuerySchema } from './hr.schema';

/**
 * The employee picker for raising something on an employee's behalf (migration 044),
 * mounted at `/api/admin/hr`.
 *
 * Its own route rather than the directory's, because whoever may raise leave or a
 * correction for people must be able to FIND them without also holding `hrm.employees.view`
 * — and needs only enough to choose the right person: name, code, department, designation.
 * Approved, not deleted; a page at a time, searched by name, code or email.
 */
export const hrOnBehalfAdminRouter = Router();

hrOnBehalfAdminRouter.use(requireActor);

const pickerQuerySchema = pageQuerySchema.extend({
  q: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((value) => (value ? value : undefined)),
});

type PickerRow = RowDataPacket & {
  id: number;
  name: string;
  employee_code: string;
  email: string;
  department_name: string | null;
  designation_name: string | null;
  is_active: number;
};

const likeTerm = (q: string) => `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

hrOnBehalfAdminRouter.get(
  '/on-behalf/employees',
  // Also for naming a department head (phase 5): the same "choose an employee".
  requirePermission('hrm.leave.create', 'hrm.permission.create', 'hrm.corrections.create', 'hrm.requests.create', 'hrm.hierarchy.manage'),
  validateQuery(pickerQuerySchema),
  asyncHandler(async (_request, response) => {
    const { q, page, pageSize } = response.locals.query as z.infer<typeof pickerQuerySchema>;
    const conditions = ["u.approval_status = 'approved'", 'u.deleted_at IS NULL'];
    const params: SqlParam[] = [];
    if (q) {
      conditions.push('(u.name LIKE ? OR u.employee_code LIKE ? OR u.email LIKE ?)');
      const term = likeTerm(q);
      params.push(term, term, term);
    }
    const where = `WHERE ${conditions.join(' AND ')}`;

    const count = await queryOne<RowDataPacket & { total: number }>(`SELECT COUNT(*) AS total FROM hr_users u ${where}`, params);
    // LIMIT/OFFSET interpolated: Zod-validated positive integers, pageSize capped at 100.
    const rows = await query<PickerRow>(
      `SELECT u.id, u.name, u.employee_code, u.email, u.is_active,
              d.name AS department_name, g.name AS designation_name
         FROM hr_users u
         LEFT JOIN hr_departments d  ON d.id = u.department_id
         LEFT JOIN hr_designations g ON g.id = u.designation_id
         ${where}
        ORDER BY u.name ASC, u.id ASC
        LIMIT ${Number(pageSize)} OFFSET ${Number((page - 1) * pageSize)}`,
      params,
    );

    response.json({
      success: true,
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        employeeCode: row.employee_code,
        email: row.email,
        departmentName: row.department_name,
        designationName: row.designation_name,
        isActive: Number(row.is_active) === 1,
      })),
      total: Number(count?.total ?? 0),
      page,
      pageSize,
    });
  }),
);
