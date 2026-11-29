import { Router } from 'express';
import { z } from 'zod';
import { requireHrActor } from '../../../middleware/hrActor';
import { asyncHandler } from '../../../middleware/errorHandler';
import { mobileSyncLimiter } from '../../../middleware/rateLimit';
import { validateBody, validateQuery } from '../../../middleware/validate';
import { notFound } from '../../../utils/httpError';
import {
  myPermissionsQuerySchema,
  permissionApplySchema,
  permissionPreviewQuerySchema,
  type PermissionApplyInput,
} from './permission.schema';
import {
  applyForPermission,
  cancelPermission,
  findPermission,
  listPermissions,
  permissionPolicy,
  previewPermission,
} from './permission.service';

/**
 * Permission for the employee — the HR app, Bearer-only, mounted at `/api/hr/permissions`.
 *
 * Like leave.routes, every route acts on the SIGNED-IN employee and none can name anybody
 * else. HR decides on the website (`permissionAdmin.routes.ts`).
 */
export const hrPermissionRouter = Router();

hrPermissionRouter.use(requireHrActor);

const idParam = z.coerce.number().int().positive();

function parseId(value: string | undefined): number {
  const result = idParam.safeParse(value);
  if (!result.success) throw notFound('Permission request not found.');
  return result.data;
}

/** Whether Permission is offered, and the company's monthly allowance (the policy, not a balance). */
hrPermissionRouter.get(
  '/policy',
  asyncHandler(async (_request, response) => {
    response.json({ success: true, ...(await permissionPolicy()) });
  }),
);

/** How long the permission is and whether it would be accepted, without asking. */
hrPermissionRouter.get(
  '/preview',
  validateQuery(permissionPreviewQuerySchema),
  asyncHandler(async (request, response) => {
    const draft = response.locals.query as z.infer<typeof permissionPreviewQuerySchema>;
    response.json({ success: true, ...(await previewPermission(request.hrActor!.id, draft)) });
  }),
);

hrPermissionRouter.get(
  '/requests',
  validateQuery(myPermissionsQuerySchema),
  asyncHandler(async (request, response) => {
    const { status, page, pageSize } = response.locals.query as z.infer<typeof myPermissionsQuerySchema>;
    const result = await listPermissions({ userId: request.hrActor!.id, status, order: 'newest' }, { page, pageSize });
    response.json({ success: true, ...result });
  }),
);

hrPermissionRouter.get(
  '/requests/:id',
  asyncHandler(async (request, response) => {
    const found = await findPermission(parseId(request.params.id));
    if (!found || found.userId !== request.hrActor!.id) throw notFound('Permission request not found.');
    response.json({ success: true, request: found });
  }),
);

/** Asks. 201 with the new request, or 200 with `deduplicated: true` for a retry. */
hrPermissionRouter.post(
  '/requests',
  mobileSyncLimiter,
  validateBody(permissionApplySchema),
  asyncHandler(async (request, response) => {
    const input = request.body as PermissionApplyInput;
    const result = await applyForPermission(request.hrActor!.id, input);
    response.status(result.deduplicated ? 200 : 201).json({ success: true, ...result });
  }),
);

hrPermissionRouter.post(
  '/requests/:id/cancel',
  mobileSyncLimiter,
  asyncHandler(async (request, response) => {
    const cancelled = await cancelPermission(request.hrActor!.id, parseId(request.params.id));
    response.json({ success: true, request: cancelled });
  }),
);
