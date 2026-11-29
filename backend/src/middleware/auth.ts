import crypto from 'node:crypto';
import type { RequestHandler } from 'express';
import { config } from '../config/env';
import { forbidden, HttpError, unauthorized } from '../utils/httpError';
import { verifySession, type SessionPayload } from '../modules/admin/auth.service';
import { GATE_MESSAGES, gateAccount, gateEmail } from '../modules/accounts/access.service';
import { tagAuth } from '../routeCatalogue';

/**
 * Checks a valid website session against its account (migration 042): still switched
 * on, and not signed out everywhere since the cookie was issued (a password change,
 * reset or switch-off bumps the account's session version). Returns the account id, or
 * null for the root administrator signed in from the environment with no account.
 *
 * A failure is a 401, so the website sends the person to sign in — where a switched-off
 * account is told so.
 */
export async function checkWebsiteSession(payload: SessionPayload): Promise<number | null> {
  const gate =
    payload.acc !== undefined ? await gateAccount(payload.acc, null, payload.sv) : await gateEmail(payload.sub, null);
  if (!gate.ok) {
    const { code, message } = GATE_MESSAGES[gate.reason];
    throw new HttpError(401, message, { code });
  }
  return gate.accountId;
}

/** Rejects the request unless it carries a valid admin session cookie. */
export const requireAuth: RequestHandler = tagAuth((request, _response, next) => {
  const token = request.cookies?.[config.admin.sessionCookieName];

  if (typeof token !== 'string' || token.length === 0) {
    next(unauthorized('Please sign in to continue.'));
    return;
  }

  const payload = verifySession(token);

  if (!payload) {
    next(unauthorized('Your session has expired. Please sign in again.'));
    return;
  }

  checkWebsiteSession(payload)
    .then((accountId) => {
      request.admin = { email: payload.sub, csrf: payload.csrf };
      request.accountId = accountId;
      next();
    })
    .catch(next);
}, 'website');

function timingSafeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'utf8');
  const bufferB = Buffer.from(b, 'utf8');
  if (bufferA.length !== bufferB.length) return false;
  return crypto.timingSafeEqual(bufferA, bufferB);
}

/**
 * CSRF protection for state-changing admin routes.
 *
 * The token is minted at sign-in, embedded in the signed session token and mirrored in
 * a JavaScript-readable cookie. A cross-site request can send the cookie but cannot
 * read it to set the `X-CSRF-Token` header, so the two will not match.
 */
export const requireCsrf: RequestHandler = (request, _response, next) => {
  if (!request.admin) {
    next(unauthorized());
    return;
  }

  const header = request.get('X-CSRF-Token');

  if (!header || !timingSafeEqual(header, request.admin.csrf)) {
    next(forbidden('Your session could not be verified. Please refresh the page and try again.'));
    return;
  }

  next();
};
