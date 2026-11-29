import crypto from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { execute, queryOne, withTransaction } from '../../db/pool';
import { passwordResetEmail } from '../../services/email';
import { sendMail } from '../../services/mailer';
import { logger } from '../../utils/logger';
import { hashPassword, resolveAccount, revokeAccountSessions, setAccountPassword } from './account.service';

/**
 * Forgotten passwords, for every JMK app: a six-digit code by email, then a new password
 * for the ACCOUNT — so it changes on the website, the telecaller app and the HR app at
 * once, and every device is signed out.
 *
 * The code has the sign-up codes' safety (migration 011): about twenty bits, so what
 * protects it is few chances and little time —
 *   - it expires in ten minutes;
 *   - it dies after five wrong guesses;
 *   - asking for a new one kills every earlier one;
 *   - both endpoints are rate limited per network.
 *
 * Nothing here says whether an email has an account. Asking for a code answers the same
 * way for any address, and a wrong code reads the same as an unknown address. A request
 * within a minute of the last one sends nothing, silently, so the answer cannot be used
 * to tell either.
 */

export const RESET_TTL_MINUTES = 10;
export const RESET_MAX_ATTEMPTS = 5;
export const RESET_COOLDOWN_SECONDS = 60;

function generateCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

function hashCode(code: string): string {
  return crypto.createHash('sha256').update(code, 'utf8').digest('hex');
}

function hashesMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/**
 * Emails a code if the address has an account that is switched on. Returns nothing the
 * caller could tell apart: the route answers the same in every case.
 */
export async function requestPasswordReset(email: string, ip: string | null): Promise<void> {
  const account = await resolveAccount(email);
  if (!account || account.status !== 'active') return;

  const recent = await queryOne<RowDataPacket & { age: number }>(
    `SELECT TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age
       FROM account_password_resets WHERE account_id = ? ORDER BY id DESC LIMIT 1`,
    [account.id],
  );
  if (recent && Number(recent.age) < RESET_COOLDOWN_SECONDS) {
    logger.info('Password reset code not resent: asked again within the cooldown', { accountId: account.id });
    return;
  }

  const code = generateCode();
  await execute('UPDATE account_password_resets SET consumed_at = NOW() WHERE account_id = ? AND consumed_at IS NULL', [
    account.id,
  ]);
  await execute(
    `INSERT INTO account_password_resets (account_id, code_hash, expires_at, requested_ip)
     VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), ?)`,
    [account.id, hashCode(code), RESET_TTL_MINUTES, ip],
  );

  const message = passwordResetEmail({ name: account.name, code, expiresInMinutes: RESET_TTL_MINUTES });
  const delivery = await sendMail({
    to: account.email,
    subject: message.subject,
    html: message.html,
    text: message.text,
    type: 'password-reset',
  });
  // Never the code: it is a live credential for ten minutes.
  logger.info('Password reset code issued', { accountId: account.id, delivery });
}

export type ResetOutcome = { ok: true; accountId: number; sessionsRevoked: number } | { ok: false };

/**
 * Checks the code and, when it is right, sets the new password for the account and ends
 * every session it has. A wrong guess costs an attempt before anything else, so the cap
 * cannot be dodged by abandoning the request.
 */
export async function resetPasswordWithCode(email: string, code: string, newPassword: string): Promise<ResetOutcome> {
  const account = await resolveAccount(email);
  if (!account || account.status !== 'active') return { ok: false };

  const candidate = await queryOne<RowDataPacket & { id: number; code_hash: string }>(
    `SELECT id, code_hash FROM account_password_resets
      WHERE account_id = ? AND consumed_at IS NULL AND expires_at > NOW() AND attempts < ?
      ORDER BY id DESC LIMIT 1`,
    [account.id, RESET_MAX_ATTEMPTS],
  );
  if (!candidate) return { ok: false };

  if (!hashesMatch(candidate.code_hash, hashCode(code))) {
    await execute('UPDATE account_password_resets SET attempts = attempts + 1 WHERE id = ?', [candidate.id]);
    return { ok: false };
  }

  const passwordHash = await hashPassword(newPassword);

  const sessionsRevoked = await withTransaction(async (connection) => {
    // Consumed first and guarded, so two requests carrying the same code cannot both win.
    const [consumed] = await connection.execute<ResultSetHeader>(
      'UPDATE account_password_resets SET consumed_at = NOW() WHERE id = ? AND consumed_at IS NULL',
      [candidate.id],
    );
    if (consumed.affectedRows === 0) return null;

    await setAccountPassword(connection, account.id, passwordHash);
    // The code reached their inbox, so the address is theirs.
    await connection.execute(
      'UPDATE accounts SET email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = ?',
      [account.id],
    );
    return revokeAccountSessions(connection, account.id);
  });

  if (sessionsRevoked === null) return { ok: false };
  logger.info('Password reset with an emailed code', { accountId: account.id, sessionsRevoked });
  return { ok: true, accountId: account.id, sessionsRevoked };
}
