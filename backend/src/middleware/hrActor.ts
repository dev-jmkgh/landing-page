import crypto from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { config } from '../config/env';
import { queryOne, type RowDataPacket } from '../db/pool';
import { GATE_MESSAGES, gateAccount, gateProfile } from '../modules/accounts/access.service';
import { requestPermissions } from '../modules/accounts/rbac.service';
import { verifySession } from '../modules/admin/auth.service';
import { verifyHrAccessTokenClaims, type HrActor } from '../modules/hr/hrAuth.service';
import { HR_ROLES, type HrRole } from '../modules/hr/hr.schema';
import { forbidden, HttpError, unauthorized } from '../utils/httpError';
import { tagAuth } from '../routeCatalogue';
import { checkWebsiteSession } from './auth';

/**
 * Resolves the caller of an HR route — the employee — from either of two credentials:
 *
 *   Bearer token   the HR app. Audience `jmk-hr`; a telecalling token does not verify.
 *   Website cookie HR SELF-SERVICE on the website (phase 7 of docs/unified-platform.md):
 *                  the website session's account, mapped onto its HR profile. Writes need
 *                  the CSRF header, exactly as on the admin routes.
 *
 * A Bearer token wins when both are present. Either way the account behind it is checked
 * on every request — switched on, allowed HR Management, not signed out everywhere — and
 * the handlers see one `request.hrActor`, whichever client it was.
 *
 * Punches stay on the phone (`requireHrBearer`): attendance is proved by the phone's
 * location, which a browser cannot give.
 */

function bearer(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !value) return null;
  return value.trim() || null;
}

function sameToken(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'utf8');
  const bufferB = Buffer.from(b, 'utf8');
  return bufferA.length === bufferB.length && crypto.timingSafeEqual(bufferA, bufferB);
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The website session as an HR employee, or the refusal to give. */
async function fromCookie(request: Request): Promise<HrActor> {
  const cookie = request.cookies?.[config.admin.sessionCookieName];
  if (typeof cookie !== 'string' || cookie.length === 0) throw unauthorized('Please sign in to continue.');
  const payload = verifySession(cookie);
  if (!payload) throw unauthorized('Your session has expired. Please sign in again.');

  const accountId = await checkWebsiteSession(payload);
  const row = await queryOne<RowDataPacket & { id: number; name: string; email: string; role: HrRole; account_id: number | null }>(
    `SELECT id, name, email, role, account_id FROM hr_users
      WHERE ${accountId !== null ? 'account_id = ?' : 'email = ?'}
        AND approval_status = 'approved' AND is_active = 1 AND deleted_at IS NULL
      LIMIT 1`,
    [accountId ?? payload.sub],
  );
  if (!row) throw forbidden('This account has no HR profile, so there is nothing to show here.');

  const gate = row.account_id !== null ? await gateAccount(Number(row.account_id), 'hrm') : await gateProfile('hr_users', row.id, 'hrm');
  if (!gate.ok) {
    const { code, message } = GATE_MESSAGES[gate.reason];
    throw new HttpError(gate.reason === 'no_access' ? 403 : 401, message, { code });
  }

  if (!SAFE_METHODS.has(request.method)) {
    const header = request.get('X-CSRF-Token');
    if (!header || !sameToken(header, payload.csrf)) {
      throw forbidden('Your session could not be verified. Please refresh the page and try again.');
    }
  }

  request.admin = { email: payload.sub, csrf: payload.csrf };
  request.accountId = gate.accountId;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: HR_ROLES.includes(row.role) ? row.role : 'employee',
    accountId: gate.accountId,
    via: 'cookie',
  };
}

export const requireHrActor: RequestHandler = tagAuth((request, _response, next) => {
  if (request.hrActor) {
    next();
    return;
  }

  void (async () => {
    const token = bearer(request.get('Authorization'));
    let actor: HrActor;

    if (!token) {
      actor = await fromCookie(request);
    } else {
      const verified = verifyHrAccessTokenClaims(token);
      if (!verified) throw unauthorized('Your session has expired. Please sign in again.');
      actor = verified.actor;

      /*
       * The role is validated against the enum rather than trusted from the token. It is
       * signed, so it cannot be forged — but it can be STALE: a token minted before a role
       * was renamed still carries the old string. Refusing turns a silent
       * mis-authorisation into a sign-in prompt.
       */
      if (!HR_ROLES.includes(actor.role)) throw unauthorized('Your session is no longer valid. Please sign in again.');

      /*
       * The account behind the token (migration 042), on EVERY request: switched on, still
       * allowed the HR app, and not signed out everywhere since the token was minted. A
       * 401, so the app tries its refresh token — which the same switch-off revoked — and
       * lands on the sign-in screen, where the reason is given.
       */
      const gate =
        verified.acc !== undefined ? await gateAccount(verified.acc, 'hrm', verified.sv) : await gateProfile('hr_users', actor.id, 'hrm');
      if (!gate.ok) {
        const { code, message } = GATE_MESSAGES[gate.reason];
        throw new HttpError(401, message, { code });
      }
      request.accountId = gate.accountId;
      actor.accountId = gate.accountId;
      actor.via = 'bearer';
    }

    // The account's HR permissions (migration 043), for `requirePermission` and `can`.
    actor.permissions = await requestPermissions(request, 'hrm');
    request.hrActor = actor;
    next();
  })().catch(next);
}, 'hr-employee');

/** For what only the phone can do — punching in and out, proved by its location. */
export const requireHrBearer: RequestHandler = (request, _response, next) => {
  if (request.hrActor?.via === 'cookie') {
    next(forbidden('Check in and out on the JMK HR app on your phone.'));
    return;
  }
  next();
};

/*
 * Role rank checks (`requireHrRole`) are gone: HR app routes name a permission with
 * `requirePermission` (migration 043), and service code asks `can(actor, …)`.
 */
