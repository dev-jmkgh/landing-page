import type { RequestHandler } from 'express';
import { config } from '../config/env';
import { queryOne, type RowDataPacket } from '../db/pool';
import { checkWebsiteSession, requireCsrf } from './auth';
import { verifySession } from '../modules/admin/auth.service';
import { GATE_MESSAGES, gateAccount, gateEmail, gateProfile, type AppCode } from '../modules/accounts/access.service';
import { requestPermissions } from '../modules/accounts/rbac.service';
import { verifyAccessTokenClaims } from '../modules/telecalling/auth/mobileAuth.service';
import type { Actor } from '../modules/telecalling/actor';
import type { EmployeeRole } from '../modules/telecalling/shared.schema';
import { tagAuth } from '../routeCatalogue';
import { forbidden, HttpError, unauthorized } from '../utils/httpError';
import { describeError, logger } from '../utils/logger';

/**
 * Resolves the caller of a telecalling route to a single `Actor`, whichever credential
 * they presented.
 *
 * Two clients, two mechanisms, one identity:
 *
 *   Bearer token  — the mobile app. Stateless; the JWT carries the role.
 *   Cookie session — the admin web app. The cookie carries only an email, so the
 *                    employee row is loaded to find the role.
 *
 * Everything downstream reads `request.actor` and never asks which was used. That is
 * the point: authorisation logic written twice is authorisation logic that disagrees
 * with itself.
 */

interface EmployeeRow extends RowDataPacket {
  id: number;
  name: string;
  email: string;
  role: EmployeeRole;
  is_active: number;
  approval_status: 'pending' | 'approved' | 'rejected';
}

/**
 * Maps an admin cookie session onto a telecalling employee.
 *
 * The website's admin session proves only an email address. To act on leads that email
 * must also correspond to an active `telecaller_users` row — which is what makes the
 * telecalling permission model independent of who can read website enquiries.
 */
async function actorFromEmail(email: string): Promise<Actor | null> {
  const row = await queryOne<EmployeeRow>(
    `SELECT id, name, email, role, is_active, approval_status
       FROM telecaller_users
      WHERE email = ?
      LIMIT 1`,
    [email],
  );

  /*
   * approval_status is checked explicitly even though a pending row also has
   * is_active = 0, which would already fail this test.
   *
   * Stating both is deliberate: this is the path by which a website admin cookie becomes
   * a telecalling actor, and it is the single most valuable thing for a self-registered
   * account to reach. Relying on the implicit is_active = 0 would make the safety of this
   * line depend on a convention enforced in a different file.
   */
  if (!row || row.is_active !== 1 || row.approval_status !== 'approved') return null;

  return { id: row.id, name: row.name, email: row.email, role: row.role, via: 'cookie' };
}

/** Extracts a Bearer token, or null when the header is absent or malformed. */
function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, token] = header.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) return null;
  return token.trim() || null;
}

/**
 * The HR profile behind a website session, for the HR office pages (phase 7): approved,
 * switched on, not deleted. Acting as it, someone who runs HR but has no telecalling profile
 * can use the HR pages their permissions allow.
 */
async function hrOfficeActor(accountId: number | null, email: string): Promise<Actor | null> {
  const row = await queryOne<RowDataPacket & { id: number; name: string; email: string }>(
    `SELECT id, name, email FROM hr_users
      WHERE ${accountId !== null ? 'account_id = ?' : 'email = ?'}
        AND approval_status = 'approved' AND is_active = 1 AND deleted_at IS NULL
      LIMIT 1`,
    [accountId ?? email],
  );
  if (!row) return null;
  return { id: row.id, name: row.name, email: row.email, role: 'telecaller', via: 'cookie', accountId, profile: 'hr' };
}

/**
 * Requires an authenticated telecalling actor.
 *
 * A Bearer token wins when both are present: an explicit Authorization header is a
 * deliberate act by a client, whereas a cookie rides along on every request from a
 * browser that happens to have one.
 */
export const requireActor: RequestHandler = tagAuth(
  (request, response, next) => resolveActor(request, response, next, false),
  'staff',
);

/**
 * `requireActor` for the HR office pages (`/api/admin/hr`): a website session with no
 * telecalling profile acts as its HR profile instead (phase 7). Everything there is gated by
 * `hrm.*` permissions on the ACCOUNT, so which profile signs the audit entry is all it
 * changes; the entry carries the account too.
 */
export const requireOfficeActor: RequestHandler = tagAuth(
  (request, response, next) => resolveActor(request, response, next, true),
  'hr-office',
);

const resolveActor = (
  request: Parameters<RequestHandler>[0],
  _response: Parameters<RequestHandler>[1],
  next: Parameters<RequestHandler>[2],
  allowHrProfile: boolean,
): void => {
  /*
   * Already resolved by an earlier router on the same request.
   *
   * Several admin routers share one prefix (`/api/admin/hr` has seven) and each applies
   * this middleware; a request falls through the ones that do not match. Without this
   * check a cookie session paid one `telecaller_users` lookup per router it passed.
   */
  if (request.actor) {
    next();
    return;
  }

  void (async () => {
    const token = bearerToken(request.get('Authorization'));

    if (token) {
      const verified = verifyAccessTokenClaims(token);
      if (!verified) {
        next(unauthorized('Your session has expired. Please sign in again.'));
        return;
      }
      /*
       * The account behind the token (migration 042), on EVERY request: switched on,
       * still allowed the telecaller app, and not signed out everywhere since the token
       * was minted. A 401, so the app tries its refresh token — revoked by the same
       * switch-off — and lands on the sign-in screen, where the reason is given.
       */
      const gate =
        verified.acc !== undefined
          ? await gateAccount(verified.acc, 'telecalling', verified.sv)
          : await gateProfile('telecaller_users', verified.actor.id, 'telecalling');
      if (!gate.ok) {
        const { code, message } = GATE_MESSAGES[gate.reason];
        next(new HttpError(401, message, { code }));
        return;
      }
      request.accountId = gate.accountId;
      // The account's Telecalling permissions (migration 043), for `requirePermission`
      // and for the service code's `can`.
      verified.actor.permissions = await requestPermissions(request, 'telecalling');
      verified.actor.accountId = gate.accountId;
      verified.actor.profile = 'telecalling';
      request.actor = verified.actor;
      next();
      return;
    }

    const cookie = request.cookies?.[config.admin.sessionCookieName];

    if (typeof cookie !== 'string' || cookie.length === 0) {
      next(unauthorized('Please sign in to continue.'));
      return;
    }

    const payload = verifySession(cookie);
    if (!payload) {
      next(unauthorized('Your session has expired. Please sign in again.'));
      return;
    }

    // Switched on, and not signed out everywhere since this cookie was issued.
    const accountId = await checkWebsiteSession(payload);

    const actor =
      (await actorFromEmail(payload.sub).then((found) => (found ? { ...found, profile: 'telecalling' as const } : null))) ??
      (allowHrProfile ? await hrOfficeActor(accountId, payload.sub) : null);

    if (!actor) {
      // Signed in to the website admin, but not a telecalling user. A real and
      // recoverable situation — an admin needs a `telecaller_users` row too — so say
      // what to do rather than returning a bare 403.
      next(
        forbidden(
          'This account is not set up for the telecalling system. Ask an administrator to add you as an employee.',
        ),
      );
      return;
    }

    // The cookie path proves identity but not CSRF. State-changing cookie requests
    // still go through `requireCsrf`, which is applied alongside this middleware on
    // the admin router.
    request.admin = { email: payload.sub, csrf: payload.csrf };
    request.accountId = accountId;
    actor.permissions = await requestPermissions(request, 'telecalling');
    actor.accountId = accountId;
    request.actor = actor;
    next();
  })().catch((error) => {
    if (!(error instanceof HttpError)) logger.error('Actor resolution failed', describeError(error));
    next(error);
  });
};

/**
 * Requires the signed-in account to be allowed `app` (migration 042). Mounted in front of
 * an application's website routes — `requireActor` or `requireAuth` runs first and sets
 * `request.accountId`.
 *
 * A 403, not a 401: the person is signed in and their session is fine; they may not open
 * this application. A 401 would send the website to the sign-in page and straight back.
 */
export function requireApp(app: AppCode): RequestHandler {
  return tagAuth((request, _response, next) => {
    const check =
      typeof request.accountId === 'number'
        ? gateAccount(request.accountId, app)
        : request.admin?.email
          ? gateEmail(request.admin.email, app)
          : request.actor
            ? gateProfile('telecaller_users', request.actor.id, app)
            : null;
    if (!check) {
      next(unauthorized());
      return;
    }
    check
      .then((gate) => {
        if (gate.ok) {
          next();
          return;
        }
        const { code, message } = GATE_MESSAGES[gate.reason];
        next(new HttpError(gate.reason === 'no_access' ? 403 : 401, message, { code }));
      })
      .catch(next);
  }, 'app-access');
}

/*
 * Role rank checks (`requireRole`) are gone: every route names the permission it needs
 * with `requirePermission` (modules/accounts/rbac.service.ts, migration 043), always on
 * the route, never inferred from what the UI chose to render.
 */

/**
 * Rejects a cookie-authenticated caller on routes meant only for the mobile app.
 *
 * Used by the refresh and push-token endpoints, which manage device sessions and have
 * no meaning for a browser.
 */
export const requireBearer: RequestHandler = (request, _response, next) => {
  if (!request.actor) {
    next(unauthorized());
    return;
  }
  if (request.actor.via !== 'bearer') {
    next(forbidden('This endpoint is only available to the mobile app.'));
    return;
  }
  next();
};

/**
 * CSRF protection for state-changing telecalling routes — but only where it means
 * anything.
 *
 * CSRF exists because a browser attaches a cookie to a cross-site request automatically,
 * so possession of the cookie does not prove the user intended the request. A Bearer
 * token is the opposite: nothing attaches it automatically, another origin cannot read
 * it out of the app's secure storage, and a cross-site form post cannot set an
 * `Authorization` header at all. Demanding a CSRF token from a Bearer caller therefore
 * protects nothing and simply breaks the mobile app — which is what it did, until this
 * middleware replaced a bare `requireCsrf` on the admin telecalling router.
 *
 * This is not a bypass. Reaching the `bearer` branch requires a valid access JWT whose
 * audience is `jmk-mobile`; an admin cookie session is signed with the same secret but
 * carries `jmk-admin`, and `verifyAccessToken` rejects it. So a stolen cookie value
 * cannot be replayed in the header to skip the check.
 */
export const requireCsrfForCookieSession: RequestHandler = (request, response, next) => {
  if (!request.actor) {
    next(unauthorized());
    return;
  }

  if (request.actor.via === 'bearer') {
    next();
    return;
  }

  requireCsrf(request, response, next);
};
