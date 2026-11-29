import { createHash } from 'node:crypto';
import type { ApiResponse, E2EContext, Json } from './context';

/**
 * appAccess — application access and forgotten passwords (migration 042, phase 2 of
 * docs/unified-platform.md).
 *
 *   - access follows the account's profiles until an administrator decides otherwise;
 *   - switching an app off ends that app's phone sessions, refuses its next request,
 *     its refresh and its sign-in, and leaves the person's other apps alone;
 *   - the website: the session lists only the apps the person can open, a switched-off
 *     app is a 403 (not a sign-in loop), and a switched-off account or "sign out
 *     everywhere" ends the cookie on its next request;
 *   - nobody changes their own access; only an administrator changes anyone's;
 *   - forgotten passwords: one answer for every address, a cooldown, five guesses, ten
 *     minutes, single use, and the new password works everywhere and ends every session.
 *
 * Fixtures are this section's own (`aa.*@example.test`). Emailed codes are recovered from
 * their stored SHA-256, as the email-verification section does: a million hashes.
 */

const SEED_PASSWORD = 'correct-horse-battery';
const NEW_PASSWORD = 'aa-reset-by-emailed-code';

export async function run(ctx: E2EContext): Promise<void> {
  console.log('\napp access and forgotten passwords');

  const { check, utcDb, adminAsBearer: admin, base, makeClient } = ctx;

  const rows = async (statement: string, params: unknown[] = []): Promise<Json[]> => {
    const [result] = (await utcDb.query(statement, params)) as [Json[], unknown];
    return result;
  };
  const count = async (statement: string, params: unknown[] = []): Promise<number> =>
    Number((await rows(statement, params))[0]?.n ?? Number.NaN);
  const must = (label: string, condition: boolean, detail?: unknown): void => {
    check(label, condition, detail);
    if (!condition) throw new Error(`fixture failed: ${label} — ${JSON.stringify(detail)}`);
  };

  const tag = Date.now().toString(36).slice(-5);
  const device = { name: 'e2e-app-access', platform: 'android' };
  const mobileLogin = (email: string, password: string) =>
    makeClient(base).post('/mobile/auth/login', { email, password, device });
  const hrLogin = (email: string, password: string) =>
    makeClient(base).post('/hr/auth/login', { email, password, device });

  /** Signs in on the website and returns a client carrying the cookie and CSRF token. */
  const websiteSignIn = async (email: string, password: string) => {
    const response = await fetch(`${base}/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const json = (await response.json().catch(() => ({}))) as Json;
    const cookies = response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const client = makeClient(base);
    const call = (method: string, path: string, body?: unknown): Promise<ApiResponse> =>
      client.call(method, path, body, { Cookie: cookies, 'X-CSRF-Token': String(json.csrfToken ?? '') });
    return { status: response.status, json, call };
  };

  /** The code in the latest live reset row for an account, recovered from its hash. */
  const latestResetCode = async (accountId: number): Promise<string> => {
    const wanted = (
      await rows(
        'SELECT code_hash FROM account_password_resets WHERE account_id = ? AND consumed_at IS NULL ORDER BY id DESC LIMIT 1',
        [accountId],
      )
    )[0]?.code_hash as string | undefined;
    if (!wanted) return '';
    for (let i = 0; i < 1_000_000; i += 1) {
      const candidate = String(i).padStart(6, '0');
      if (createHash('sha256').update(candidate, 'utf8').digest('hex') === wanted) return candidate;
    }
    return '';
  };

  /* ---------------------------------------------------------------- fixtures */

  // One person in both phone apps and on the website: the same email in all three tables.
  const email = `aa.both.${tag}@example.test`;
  const tc = await ctx.createSignedInEmployee({ name: 'Asha Access', email, role: 'telecaller' });
  const hr = await ctx.createSignedInHrEmployee({ name: 'Asha Access', email });
  await utcDb.query(
    `INSERT INTO admin_users (email, password_hash, name, is_active)
     SELECT email, password_hash, 'Asha Access', 1 FROM telecaller_users WHERE id = ?`,
    [tc.id],
  );
  const accountId = Number((await rows('SELECT id FROM accounts WHERE email = ?', [email]))[0]?.id);
  must('the fixture person has one account across both apps', accountId > 0, { accountId });

  /* ------------------------------------------------------- the default rule */

  const listed = await admin.get(`/admin/accounts?q=${encodeURIComponent(email)}`);
  const summary = (listed.json.items as Json[] | undefined)?.[0];
  check(
    'an administrator finds the account, with both profiles',
    listed.status === 200 && summary?.id === accountId && Boolean(summary?.profiles?.telecalling) && Boolean(summary?.profiles?.hr),
    listed.json,
  );
  check(
    'with no decision made, access follows the profiles (both apps on) and nothing is marked as decided',
    summary?.access?.telecalling?.enabled === true &&
      summary?.access?.hrm?.enabled === true &&
      summary?.access?.telecalling?.explicit === false,
    summary?.access,
  );

  const supervisor = await ctx.createSignedInEmployee({
    name: 'AA Supervisor',
    email: `aa.supervisor.${tag}@example.test`,
    role: 'supervisor',
  });
  check(
    'only an administrator can see or change access',
    (await supervisor.client.get('/admin/accounts')).status === 403 &&
      (await supervisor.client.put(`/admin/accounts/${accountId}/access/hrm`, { enabled: false })).status === 403,
  );

  const adminAccountId = Number(
    (await rows('SELECT account_id FROM telecaller_users WHERE id = ?', [ctx.adminId]))[0]?.account_id,
  );
  const own = await admin.put(`/admin/accounts/${adminAccountId}/access/telecalling`, { enabled: false });
  check('an administrator cannot switch off their own access', own.status === 409 && own.json.code === 'own_account', own.json);

  /* ------------------------------------------------- switching one app off */

  const off = await admin.put(`/admin/accounts/${accountId}/access/hrm`, { enabled: false });
  check(
    'switching the HR app off is recorded as a decision and ends its phone sessions',
    off.status === 200 &&
      off.json.account?.access?.hrm?.enabled === false &&
      off.json.account?.access?.hrm?.explicit === true &&
      Number(off.json.sessionsRevoked) >= 1,
    off.json,
  );
  const hrAfter = await hr.client.get('/hr/auth/me');
  check(
    'the HR app is refused on its very next request, with the reason',
    hrAfter.status === 401 && hrAfter.json.code === 'app_access_revoked',
    hrAfter.json,
  );
  check(
    'its refresh token no longer works',
    (await makeClient(base).post('/hr/auth/refresh', { refreshToken: hr.refreshToken })).status === 401,
  );
  const hrSignIn = await hrLogin(email, SEED_PASSWORD);
  check(
    'and signing in to it says access is switched off',
    hrSignIn.status === 403 && hrSignIn.json.code === 'app_access_revoked',
    hrSignIn.json,
  );
  check(
    'while the telecaller app goes on working',
    (await tc.client.get('/mobile/auth/me')).status === 200 && (await mobileLogin(email, SEED_PASSWORD)).status === 200,
  );
  check(
    'and the decision is in the audit log',
    (await count("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'app_access_revoked' AND entity_id = ?", [accountId])) === 1,
  );

  const on = await admin.put(`/admin/accounts/${accountId}/access/hrm`, { enabled: true });
  check(
    'switched back on, the HR app signs in again',
    on.status === 200 && (await hrLogin(email, SEED_PASSWORD)).status === 200,
    on.json,
  );

  /* ------------------------------------------------------------ the website */

  const web = await websiteSignIn(email, SEED_PASSWORD);
  must('the person signs in to the website', web.status === 200, web.json);
  const session = await web.call('GET', '/admin/auth/session');
  const appCodes = ((session.json.apps as Json[] | undefined) ?? []).map((app) => app.code);
  check(
    "the website session lists the apps they can open: website enquiries — not Telecalling or HR, whose pages need a supervisor's permissions",
    session.status === 200 && appCodes.includes('enquiries') && !appCodes.includes('telecalling') && !appCodes.includes('hrm'),
    session.json.apps,
  );
  check(
    'and lists the permissions they hold, for the sidebar',
    Array.isArray(session.json.permissions) &&
      session.json.permissions.includes('enquiries.enquiries.view') &&
      !session.json.permissions.includes('telecalling.leads.view_all'),
    session.json.permissions,
  );
  check('and enquiries open', (await web.call('GET', '/admin/enquiries')).status === 200);
  check(
    'a telecaller is not offered "Accounts & access", and cannot reach it',
    session.json.canManageAccess === false && (await web.call('GET', '/admin/accounts')).status === 403,
    session.json.canManageAccess,
  );

  await admin.put(`/admin/accounts/${accountId}/access/enquiries`, { enabled: false });
  const enquiriesOff = await web.call('GET', '/admin/enquiries');
  check(
    'with website enquiries switched off, the same open session is refused with a 403 — not sent round to sign in again',
    enquiriesOff.status === 403 && enquiriesOff.json.code === 'app_access_revoked',
    enquiriesOff.json,
  );
  const sessionAfter = await web.call('GET', '/admin/auth/session');
  check(
    'and the app switcher no longer offers it',
    sessionAfter.status === 200 &&
      !((sessionAfter.json.apps as Json[] | undefined) ?? []).some((app) => app.code === 'enquiries'),
    sessionAfter.json.apps,
  );
  await admin.put(`/admin/accounts/${accountId}/access/enquiries`, { enabled: true });

  /* ------------------------------------------------- the whole account off */

  const mobileBefore = await mobileLogin(email, SEED_PASSWORD);
  must('a fresh telecaller app session for the switch-off', mobileBefore.status === 200, mobileBefore.json);
  const disabled = await admin.put(`/admin/accounts/${accountId}/status`, { active: false });
  check('the whole account is switched off', disabled.status === 200 && disabled.json.account?.status === 'disabled', disabled.json);
  const webDisabled = await web.call('GET', '/admin/auth/session');
  check(
    'the website session ends on its next request',
    webDisabled.status === 401 && webDisabled.json.code === 'account_disabled',
    webDisabled.json,
  );
  check(
    'phone sessions end everywhere',
    (await makeClient(base).post('/mobile/auth/refresh', { refreshToken: mobileBefore.json.refreshToken })).status === 401,
  );
  const disabledSignIn = await mobileLogin(email, SEED_PASSWORD);
  check(
    'and every sign-in says the account is switched off',
    disabledSignIn.status === 403 &&
      disabledSignIn.json.code === 'account_disabled' &&
      (await hrLogin(email, SEED_PASSWORD)).json.code === 'account_disabled',
    disabledSignIn.json,
  );
  await admin.put(`/admin/accounts/${accountId}/status`, { active: true });
  check('switched back on, they sign in again', (await mobileLogin(email, SEED_PASSWORD)).status === 200);

  /* ------------------------------------------------------- sign out everywhere */

  const web2 = await websiteSignIn(email, SEED_PASSWORD);
  const phone = makeClient(base);
  const phoneLogin = await phone.post('/mobile/auth/login', { email, password: SEED_PASSWORD, device });
  phone.setToken(String(phoneLogin.json.accessToken));
  must('website and phone sessions before signing out everywhere', web2.status === 200 && phoneLogin.status === 200);
  const signedOut = await admin.post(`/admin/accounts/${accountId}/sign-out`);
  check('an administrator signs the person out everywhere', signedOut.status === 200, signedOut.json);
  check(
    'which ends the website session, and even an unexpired phone access token, at once',
    (await web2.call('GET', '/admin/auth/session')).json.code === 'session_ended' &&
      (await phone.get('/mobile/auth/me')).json.code === 'session_ended',
  );

  /* ------------------------------------------------------ forgotten passwords */

  const forgotUnknown = await makeClient(base).post('/auth/password/forgot', { email: `aa.nobody.${tag}@example.test` });
  const forgot = await makeClient(base).post('/auth/password/forgot', { email });
  check(
    'asking for a code answers the same for an address with no account',
    forgotUnknown.status === 200 && forgot.status === 200 && forgotUnknown.json.message === forgot.json.message,
    { unknown: forgotUnknown.json, known: forgot.json },
  );
  check(
    'and stores one code, only as a hash',
    (await count('SELECT COUNT(*) AS n FROM account_password_resets WHERE account_id = ?', [accountId])) === 1,
  );
  await makeClient(base).post('/auth/password/forgot', { email });
  check(
    'asking again within a minute sends nothing more',
    (await count('SELECT COUNT(*) AS n FROM account_password_resets WHERE account_id = ?', [accountId])) === 1,
  );

  const code = await latestResetCode(accountId);
  must('the code is recoverable from its hash', /^\d{6}$/.test(code), code);
  const wrongCode = code === '000000' ? '000001' : '000000';

  const malformed = await makeClient(base).post('/auth/password/reset', { email, code: '12ab', password: NEW_PASSWORD });
  const shortPassword = await makeClient(base).post('/auth/password/reset', { email, code, password: 'short' });
  check(
    'a code that is not six digits and a password under 12 characters are refused on their fields',
    malformed.status === 422 && typeof malformed.json.errors?.code === 'string' &&
      shortPassword.status === 422 && typeof shortPassword.json.errors?.password === 'string',
    { malformed: malformed.json, shortPassword: shortPassword.json },
  );

  const wrong = await makeClient(base).post('/auth/password/reset', { email, code: wrongCode, password: NEW_PASSWORD });
  check(
    'a wrong code is refused, and costs a guess',
    wrong.status === 400 &&
      typeof wrong.json.errors?.code === 'string' &&
      (await count('SELECT MAX(attempts) AS n FROM account_password_resets WHERE account_id = ?', [accountId])) === 1,
    wrong.json,
  );

  const hrBefore = await hrLogin(email, SEED_PASSWORD);
  must('an HR app session from before the reset', hrBefore.status === 200, hrBefore.json);
  const reset = await makeClient(base).post('/auth/password/reset', { email, code, password: NEW_PASSWORD });
  check('the right code sets the new password', reset.status === 200, reset.json);
  check(
    'which works in both apps, while the old one works in neither',
    (await mobileLogin(email, NEW_PASSWORD)).status === 200 &&
      (await hrLogin(email, NEW_PASSWORD)).status === 200 &&
      (await mobileLogin(email, SEED_PASSWORD)).status === 401,
  );
  check(
    'and every earlier session has ended',
    (await makeClient(base).post('/hr/auth/refresh', { refreshToken: hrBefore.json.refreshToken })).status === 401,
  );
  check(
    'the code works once only',
    (await makeClient(base).post('/auth/password/reset', { email, code, password: `${NEW_PASSWORD}-2` })).status === 400,
  );
  check(
    'the reset is in the audit log',
    (await count("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'account_password_reset' AND entity_id = ?", [accountId])) === 1,
  );

  // Five wrong guesses end a code, even before it expires. (The cooldown is wound back.)
  await utcDb.query(
    'UPDATE account_password_resets SET created_at = created_at - INTERVAL 5 MINUTE WHERE account_id = ?',
    [accountId],
  );
  await makeClient(base).post('/auth/password/forgot', { email });
  const second = await latestResetCode(accountId);
  const notSecond = second === '000000' ? '000001' : '000000';
  for (let guess = 0; guess < 5; guess += 1) {
    await makeClient(base).post('/auth/password/reset', { email, code: notSecond, password: NEW_PASSWORD });
  }
  check(
    'after five wrong guesses even the right code is refused',
    (await makeClient(base).post('/auth/password/reset', { email, code: second, password: `${NEW_PASSWORD}-x` })).status === 400,
  );

  // An expired code is refused.
  await utcDb.query(
    'UPDATE account_password_resets SET created_at = created_at - INTERVAL 5 MINUTE WHERE account_id = ?',
    [accountId],
  );
  await makeClient(base).post('/auth/password/forgot', { email });
  const third = await latestResetCode(accountId);
  await utcDb.query(
    'UPDATE account_password_resets SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE account_id = ? AND consumed_at IS NULL',
    [accountId],
  );
  check(
    'an expired code is refused',
    (await makeClient(base).post('/auth/password/reset', { email, code: third, password: `${NEW_PASSWORD}-y` })).status === 400,
  );

  // A switched-off account gets no code at all.
  await admin.put(`/admin/accounts/${accountId}/status`, { active: false });
  const codesBefore = await count('SELECT COUNT(*) AS n FROM account_password_resets WHERE account_id = ?', [accountId]);
  await utcDb.query(
    'UPDATE account_password_resets SET created_at = created_at - INTERVAL 5 MINUTE WHERE account_id = ?',
    [accountId],
  );
  const forgotDisabled = await makeClient(base).post('/auth/password/forgot', { email });
  check(
    'a switched-off account is sent no code, and the answer gives nothing away',
    forgotDisabled.status === 200 &&
      (await count('SELECT COUNT(*) AS n FROM account_password_resets WHERE account_id = ?', [accountId])) === codesBefore,
    forgotDisabled.json,
  );
  await admin.put(`/admin/accounts/${accountId}/status`, { active: true });
}
