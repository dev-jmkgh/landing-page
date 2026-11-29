import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { Response } from 'express';
import { config } from '../../config/env';
import { execute, queryOne, type RowDataPacket } from '../../db/pool';
import { describeError, logger } from '../../utils/logger';
import { recordAccountSignIn, resolveAccount } from '../accounts/account.service';

/**
 * Admin authentication.
 *
 * The password is the person's JMK ACCOUNT's (migration 040) when they have an
 * `admin_users` profile — the website's — linked to it. Otherwise the email may still be
 * ADMIN_EMAIL, checked against ADMIN_PASSWORD_HASH from the environment, exactly as
 * before. Either way the password is only ever compared against a bcrypt hash — no
 * plaintext password exists in the codebase or the database.
 */

interface AdminRow extends RowDataPacket {
  id: number;
  is_active: number;
}

/**
 * Compared against when no account matches, so a wrong email and a wrong password take
 * the same amount of time and cannot be told apart.
 */
const DUMMY_HASH = '$2a$12$C6UzMDM.H6dfI/f/IKcEe.9F7d1Y2vgPQ5DR/gPCk6iiCV8AqOb1S';

/**
 * `accountId` and `sessionVersion` go into the cookie so every request can check the
 * account is still switched on and has not been signed out everywhere since (migration
 * 042). Null for the root administrator signing in from the environment with no account.
 */
export type AdminIdentity = { email: string; accountId: number | null; sessionVersion: number | null };

/** The account and its website profile, when the email has both. */
async function findDatabaseAdmin(
  email: string,
): Promise<{ admin: AdminRow | null; accountId: number; passwordHash: string; sessionVersion: number } | null> {
  try {
    const account = await resolveAccount(email);
    if (!account) return null;
    const admin = await queryOne<AdminRow>('SELECT id, is_active FROM admin_users WHERE account_id = ? LIMIT 1', [
      account.id,
    ]);
    const version = await queryOne<RowDataPacket & { session_version: number }>(
      'SELECT session_version FROM accounts WHERE id = ?',
      [account.id],
    );
    return {
      admin,
      accountId: account.id,
      passwordHash: account.password_hash,
      sessionVersion: Number(version?.session_version ?? 1),
    };
  } catch (error) {
    // A missing table or unavailable database must not break the env-based fallback.
    logger.warn('admin_users lookup failed; falling back to environment credentials', describeError(error));
    return null;
  }
}

/** Returns the identity on success, or null. Never reveals which factor failed. */
export async function authenticate(
  emailInput: string,
  password: string,
): Promise<AdminIdentity | null> {
  const email = emailInput.trim().toLowerCase();

  const record = await findDatabaseAdmin(email);
  const admin = record?.admin ?? null;

  let hash = DUMMY_HASH;
  let active = false;

  if (record && admin) {
    hash = record.passwordHash;
    active = admin.is_active === 1;
  } else if (config.admin.email && config.admin.passwordHash && email === config.admin.email) {
    hash = config.admin.passwordHash;
    active = true;
  }

  const passwordMatches = await bcrypt.compare(password, hash).catch(() => false);

  if (!passwordMatches || !active) return null;

  if (record && admin) {
    await execute('UPDATE admin_users SET last_login_at = NOW() WHERE id = ?', [admin.id]).catch(
      (error) => logger.warn('Could not record last_login_at', describeError(error)),
    );
    await recordAccountSignIn(record.accountId);
  }

  // The root administrator from the environment is still tied to their account, when
  // they have one, so switching it off or signing it out everywhere reaches the website.
  return {
    email,
    accountId: record?.accountId ?? null,
    sessionVersion: record?.sessionVersion ?? null,
  };
}

/**
 * The website for EVERY account (phase 7 of docs/unified-platform.md): someone with no
 * website profile signs in with their account's password, and the website shows what their
 * account can open — the Telecalling or HR pages their permissions allow, and HR
 * self-service for anyone with an HR profile. Whether there is anything at all is the
 * caller's question (`websiteHome`); this only proves the password.
 *
 * Tried after `authenticate`, so a website profile and the root administrator sign in
 * exactly as before.
 */
export async function authenticateAccount(emailInput: string, password: string): Promise<AdminIdentity | null> {
  const email = emailInput.trim().toLowerCase();
  let account: Awaited<ReturnType<typeof resolveAccount>> = null;
  try {
    account = await resolveAccount(email);
  } catch (error) {
    logger.warn('Account lookup failed at website sign-in', describeError(error));
  }
  const matches = await bcrypt.compare(password, account?.password_hash ?? DUMMY_HASH).catch(() => false);
  if (!account || !matches) return null;

  await recordAccountSignIn(account.id);
  const version = await queryOne<RowDataPacket & { session_version: number }>('SELECT session_version FROM accounts WHERE id = ?', [
    account.id,
  ]);
  return { email, accountId: account.id, sessionVersion: Number(version?.session_version ?? 1) };
}

export type SessionPayload = {
  sub: string;
  csrf: string;
  /** The account id and its session version at sign-in; absent on cookies from before 042. */
  acc?: number;
  sv?: number;
};

/** Issues a signed session token plus the CSRF token bound to it. */
export function createSession(identity: AdminIdentity): { token: string; csrf: string } {
  const csrf = crypto.randomBytes(24).toString('hex');
  const payload: SessionPayload = { sub: identity.email, csrf };
  if (identity.accountId !== null && identity.sessionVersion !== null) {
    payload.acc = identity.accountId;
    payload.sv = identity.sessionVersion;
  }
  const token = jwt.sign(payload, config.admin.jwtSecret, {
    expiresIn: `${config.admin.sessionTtlHours}h`,
    issuer: 'jmk-api',
    audience: 'jmk-admin',
  });

  return { token, csrf };
}

export function verifySession(token: string): SessionPayload | null {
  try {
    const payload = jwt.verify(token, config.admin.jwtSecret, {
      issuer: 'jmk-api',
      audience: 'jmk-admin',
    });

    if (typeof payload === 'string' || !payload.sub || typeof payload.csrf !== 'string') return null;

    const session: SessionPayload = { sub: String(payload.sub), csrf: payload.csrf };
    if (Number.isInteger(payload.acc) && Number.isInteger(payload.sv)) {
      session.acc = Number(payload.acc);
      session.sv = Number(payload.sv);
    }
    return session;
  } catch {
    return null;
  }
}

const baseCookieOptions = {
  sameSite: config.admin.cookieSameSite,
  secure: config.isProduction || config.admin.cookieSameSite === 'none',
  path: '/',
} as const;

export function setSessionCookies(response: Response, token: string, csrf: string): void {
  const maxAge = config.admin.sessionTtlHours * 60 * 60 * 1000;

  // Session token: not readable by JavaScript.
  response.cookie(config.admin.sessionCookieName, token, {
    ...baseCookieOptions,
    httpOnly: true,
    maxAge,
  });

  // CSRF token: deliberately readable so the client can echo it back in a header.
  response.cookie(config.admin.csrfCookieName, csrf, {
    ...baseCookieOptions,
    httpOnly: false,
    maxAge,
  });
}

export function clearSessionCookies(response: Response): void {
  response.clearCookie(config.admin.sessionCookieName, { ...baseCookieOptions, httpOnly: true });
  response.clearCookie(config.admin.csrfCookieName, { ...baseCookieOptions, httpOnly: false });
}

/** True when at least one admin credential source is configured. */
export async function isAdminConfigured(): Promise<boolean> {
  if (config.admin.email && config.admin.passwordHash) return true;

  try {
    const row = await queryOne<RowDataPacket & { total: number }>(
      'SELECT COUNT(*) AS total FROM admin_users WHERE is_active = 1',
    );
    return (row?.total ?? 0) > 0;
  } catch {
    return false;
  }
}
