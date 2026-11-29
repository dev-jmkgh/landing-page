import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import type { E2EContext, Json } from './context';

/**
 * accounts — one JMK account per person (migrations 040–041, docs/unified-platform.md).
 *
 * The email and password belong to `accounts`; the website's `admin_users`, the telecaller
 * app's `telecaller_users` and the HR app's `hr_users` are profiles linked to it. Checked:
 *
 *   - the merge (041) on rows that share an email: one account, the most recently used
 *     password wins and is copied to every profile, the merge is audited, and running it
 *     again changes nothing;
 *   - a profile row written without an account (a seed, a fixture) is adopted at sign-in;
 *   - signing up in one app with an email another app already has joins that account,
 *     with its password and no other;
 *   - a password changed or reset anywhere changes everywhere and ends every app's sessions;
 *   - an administrator creating a profile for someone with an account sets their password
 *     for all their apps, and says so;
 *   - an email edit moves the whole account, and cannot take another account's email;
 *   - the website signs in on the account's password.
 *
 * Fixtures are this section's own (`acc.*@example.test`). The merge SQL is the migration
 * file itself, run on the UTC-pinned connection as the runner runs it on the pool.
 */

/** The seed password every `createSignedIn*` fixture is given (see e2e-telecalling.ts). */
const SEED_PASSWORD = 'correct-horse-battery';

const TC_OLDER = 'acc-telecalling-january';
const HR_NEWEST = 'acc-hr-june-newest';
const ADMIN_OLDEST = 'acc-website-long-ago';
const CHANGED = 'acc-changed-in-hr-app';
const RESET_TC = 'acc-reset-by-telecalling';
const RESET_HR = 'acc-reset-by-hr-admin';
const CHANGED_TC = 'acc-changed-in-tc-app';
const ADMIN_SET = 'acc-set-by-hr-admin-1';

function splitStatements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

export async function run(ctx: E2EContext): Promise<void> {
  console.log('\naccounts — one account per person');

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
  // Cost 4: these hashes only have to verify, and the section makes a dozen of them.
  const hash = (password: string) => bcrypt.hashSync(password, 4);

  const tag = Date.now().toString(36).slice(-5);
  const device = { name: 'e2e-accounts', platform: 'android' };

  const mobileLogin = (email: string, password: string) =>
    makeClient(base).post('/mobile/auth/login', { email, password, device });
  const hrLogin = (email: string, password: string) =>
    makeClient(base).post('/hr/auth/login', { email, password, device });

  const accountOf = async (email: string): Promise<Json | undefined> =>
    (
      await rows(
        `SELECT id, email, name, password_hash,
                DATE_FORMAT(last_login_at, '%Y-%m-%d %H:%i') AS last_login,
                DATE_FORMAT(email_verified_at, '%Y-%m-%d') AS verified
           FROM accounts WHERE email = ?`,
        [email.toLowerCase()],
      )
    )[0];
  const profilesOf = async (accountId: unknown): Promise<Json[]> =>
    rows(
      `SELECT 'admin' AS app, id, password_hash FROM admin_users WHERE account_id = ?
       UNION ALL SELECT 'telecalling', id, password_hash FROM telecaller_users WHERE account_id = ?
       UNION ALL SELECT 'hr', id, password_hash FROM hr_users WHERE account_id = ?`,
      [accountId, accountId, accountId],
    );

  const mergeStatements = splitStatements(
    fs.readFileSync(path.resolve(__dirname, '../../database/migrations/041_accounts_merge.sql'), 'utf8'),
  );
  const runMerge = async () => {
    for (const statement of mergeStatements) await utcDb.query(statement);
  };

  /* ---------------------------------------------------------------- the merge */

  /*
   * Three sign-ins for one person, written as they were before migration 040: no account.
   * The telecalling one was last used in January, the HR one in June, the website one was
   * created in November — the newest row — but never signed in to. The password last
   * signed in with wins, so June. The telecalling row's email is in other case, which must
   * not make it a different person.
   */
  const mergeEmail = `acc.merge.${tag}@example.test`;
  const tcHash = hash(TC_OLDER);
  const hrHash = hash(HR_NEWEST);
  const adminHash = hash(ADMIN_OLDEST);

  const tcInsert = (await utcDb.query(
    `INSERT INTO telecaller_users
       (employee_code, name, email, password_hash, role, is_active, approval_status,
        approved_at, email_verified_at, last_login_at)
     VALUES (?, 'Merge Telecalling', ?, ?, 'telecaller', 1, 'approved', '2025-06-01', '2025-06-01', '2026-01-15 10:00:00')`,
    [`MX-${tag}1`, mergeEmail.toUpperCase(), tcHash],
  )) as [{ insertId: number }, unknown];
  const mergeTcId = tcInsert[0].insertId;
  const hrInsert = (await utcDb.query(
    `INSERT INTO hr_users
       (employee_code, name, email, password_hash, role, is_active, approval_status,
        approved_at, registered_at, email_verified_at, last_login_at, joining_date)
     VALUES (?, 'Merge HR', ?, ?, 'employee', 1, 'approved', '2025-09-01', '2025-09-01', '2025-09-01',
             '2026-06-15 10:00:00', '2024-01-01')`,
    [`MH-${tag}1`, mergeEmail, hrHash],
  )) as [{ insertId: number }, unknown];
  const mergeHrId = hrInsert[0].insertId;
  await utcDb.query(
    `INSERT INTO admin_users (email, password_hash, name, is_active, last_login_at, created_at)
     VALUES (?, ?, NULL, 1, NULL, '2026-11-01 00:00:00')`,
    [mergeEmail, adminHash],
  );

  // A telecaller who never signed in, alone on their email.
  const soloEmail = `acc.solo.${tag}@example.test`;
  const soloHash = hash('acc-solo-password');
  await utcDb.query(
    `INSERT INTO telecaller_users (employee_code, name, email, password_hash, role, is_active, approval_status)
     VALUES (?, 'Solo Telecaller', ?, ?, 'telecaller', 0, 'pending')`,
    [`MX-${tag}2`, soloEmail, soloHash],
  );

  const mergeAuditBefore = await count("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'account_merged'");
  await runMerge();

  const merged = await accountOf(mergeEmail);
  check(
    'the merge makes ONE account for three sign-ins that share an email, whatever its case',
    (await count('SELECT COUNT(*) AS n FROM accounts WHERE email = ?', [mergeEmail])) === 1 && Boolean(merged),
    merged,
  );
  check(
    'the password last signed in with wins (the HR one, June) — not the newer, never-used website row',
    merged?.password_hash === hrHash && merged?.name === 'Merge HR',
    { name: merged?.name, isHrHash: merged?.password_hash === hrHash },
  );
  check(
    'it keeps the latest sign-in and the earliest confirmed address',
    merged?.last_login === '2026-06-15 10:00' && merged?.verified === '2025-06-01',
    merged,
  );
  const mergedProfiles = await profilesOf(merged?.id);
  check(
    'all three profiles are linked to it',
    mergedProfiles.length === 3 &&
      mergedProfiles.some((p) => p.app === 'telecalling' && Number(p.id) === mergeTcId) &&
      mergedProfiles.some((p) => p.app === 'hr' && Number(p.id) === mergeHrId),
    mergedProfiles.map((p) => p.app),
  );
  check(
    'and every one now carries the winning password',
    mergedProfiles.every((p) => p.password_hash === hrHash),
    mergedProfiles.map((p) => ({ app: p.app, same: p.password_hash === hrHash })),
  );
  const mergeAudit = await rows(
    "SELECT summary, meta FROM audit_logs WHERE action = 'account_merged' AND entity_id = ?",
    [merged?.id],
  );
  check(
    'the merge is written to the audit log',
    mergeAudit.length === 1 && /Merged 3 sign-ins/.test(String(mergeAudit[0]?.summary)),
    mergeAudit,
  );

  const solo = await accountOf(soloEmail);
  const soloSetYear = Number(
    (await rows('SELECT YEAR(password_changed_at) AS y FROM accounts WHERE id = ?', [solo?.id]))[0]?.y,
  );
  check(
    'a sign-in alone on its email becomes an account too, keeping its own password',
    Boolean(solo) && solo?.password_hash === soloHash,
    solo,
  );
  check(
    'and a never-used winner still ends with a real date for its password',
    soloSetYear >= 2025,
    { soloSetYear },
  );
  check(
    'and is not reported as a merge',
    (await count("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'account_merged' AND entity_id = ?", [
      solo?.id,
    ])) === 0,
  );

  const accountsAfterFirst = await count('SELECT COUNT(*) AS n FROM accounts');
  const mergeAuditAfterFirst = await count("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'account_merged'");
  await runMerge();
  check(
    'running the merge again changes nothing',
    (await count('SELECT COUNT(*) AS n FROM accounts')) === accountsAfterFirst &&
      (await count("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'account_merged'")) === mergeAuditAfterFirst &&
      mergeAuditAfterFirst > mergeAuditBefore,
    { accountsAfterFirst, mergeAuditBefore, mergeAuditAfterFirst },
  );

  /* -------------------------------------------- one password, every app */

  check(
    'the winning password signs in to the telecaller app',
    (await mobileLogin(mergeEmail, HR_NEWEST)).status === 200,
  );
  check(
    "and the telecaller app's old password no longer does",
    (await mobileLogin(mergeEmail, TC_OLDER)).status === 401,
  );
  check('it signs in to the HR app', (await hrLogin(mergeEmail, HR_NEWEST)).status === 200);

  const website = await makeClient(base).post('/admin/auth/login', { email: mergeEmail, password: HR_NEWEST });
  check('and to the website, which has a profile on the account', website.status === 200, website.json);
  const websiteOld = await makeClient(base).post('/admin/auth/login', { email: mergeEmail, password: ADMIN_OLDEST });
  check("the website's old password no longer does", websiteOld.status === 401, websiteOld.json);

  /* ------------------------------------------------ adopted at sign-in */

  /*
   * A profile written without an account after the migration — the way the demo seeds and
   * the suite's own fixtures write them — is adopted the first time the email signs in.
   */
  const adoptEmail = `acc.adopt.${tag}@example.test`;
  await utcDb.query(
    `INSERT INTO telecaller_users
       (employee_code, name, email, password_hash, role, is_active, approval_status, approved_at, email_verified_at)
     VALUES (?, 'Adopt Me', ?, ?, 'telecaller', 1, 'approved', UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
    [`MX-${tag}3`, adoptEmail, hash('acc-adopt-first')],
  );
  check(
    'a profile with no account signs in',
    (await mobileLogin(adoptEmail, 'acc-adopt-first')).status === 200,
  );
  const adopted = await accountOf(adoptEmail);
  check(
    'and is given an account on the way',
    Boolean(adopted) && (await profilesOf(adopted?.id)).length === 1,
    adopted,
  );

  // A second profile written later, never signed in to: the password in use stays.
  await utcDb.query(
    `INSERT INTO hr_users
       (employee_code, name, email, password_hash, role, is_active, approval_status,
        approved_at, registered_at, email_verified_at)
     VALUES (?, 'Adopt Me', ?, ?, 'employee', 1, 'approved', UTC_TIMESTAMP(), UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
    [`MH-${tag}3`, adoptEmail, hash('acc-adopt-second')],
  );
  check(
    'a later, never-used profile on the same email joins the account, and the password in use stays',
    (await hrLogin(adoptEmail, 'acc-adopt-first')).status === 200 &&
      (await hrLogin(adoptEmail, 'acc-adopt-second')).status === 401 &&
      (await mobileLogin(adoptEmail, 'acc-adopt-first')).status === 200 &&
      (await profilesOf(adopted?.id)).length === 2,
  );

  /*
   * A demo seed wipes its tables and writes them again with new passwords. The account
   * left behind has no profile, so the new row's password is the one that counts.
   */
  const orphanEmail = `acc.orphan.${tag}@example.test`;
  const orphanTc = (await utcDb.query(
    `INSERT INTO telecaller_users
       (employee_code, name, email, password_hash, role, is_active, approval_status, approved_at, email_verified_at)
     VALUES (?, 'Orphan Before', ?, ?, 'telecaller', 1, 'approved', UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
    [`MX-${tag}4`, orphanEmail, hash('acc-orphan-before')],
  )) as [{ insertId: number }, unknown];
  must('the soon-orphaned profile signs in', (await mobileLogin(orphanEmail, 'acc-orphan-before')).status === 200);
  await utcDb.query("UPDATE telecaller_users SET account_id = NULL, email = CONCAT('gone.', email) WHERE id = ?", [
    orphanTc[0].insertId,
  ]);
  await utcDb.query(
    `INSERT INTO hr_users
       (employee_code, name, email, password_hash, role, is_active, approval_status,
        approved_at, registered_at, email_verified_at)
     VALUES (?, 'Orphan After', ?, ?, 'employee', 1, 'approved', UTC_TIMESTAMP(), UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
    [`MH-${tag}4`, orphanEmail, hash('acc-orphan-after')],
  );
  check(
    'a profile rewritten onto an account with no profile left takes it over with its own password',
    (await hrLogin(orphanEmail, 'acc-orphan-after')).status === 200 &&
      (await hrLogin(orphanEmail, 'acc-orphan-before')).status === 401,
  );

  /* ------------------------------------- signing up joins the account */

  const hrOnlyEmail = `acc.hronly.${tag}@example.test`;
  const hrOnly = await ctx.createSignedInHrEmployee({ name: 'Hema HR Only', email: hrOnlyEmail });

  const noProfile = await mobileLogin(hrOnlyEmail, SEED_PASSWORD);
  const wrongPassword = await mobileLogin(hrOnlyEmail, `${SEED_PASSWORD}-no`);
  check(
    'the right password for an account with no telecalling profile gets the same answer as a wrong one',
    noProfile.status === 401 && wrongPassword.status === 401 && noProfile.json.message === wrongPassword.json.message,
    { noProfile: noProfile.json, wrongPassword: wrongPassword.json },
  );

  const signupFields = { name: 'Hema HR Only', email: hrOnlyEmail, companyPhone: `98${String(Date.now()).slice(-8)}` };
  const joinWrong = await makeClient(base).post('/mobile/auth/signup', { ...signupFields, password: 'acc-not-her-password' });
  check(
    'signing up in the telecaller app with an email the HR app has needs that account\'s password',
    joinWrong.status === 422 && /already has a JMK account/.test(String(joinWrong.json.errors?.password)),
    joinWrong.json,
  );
  const joinRight = await makeClient(base).post('/mobile/auth/signup', { ...signupFields, password: SEED_PASSWORD });
  check('with it, the sign-up succeeds', joinRight.status === 201, joinRight.json);
  const hrOnlyLinks = await rows(
    `SELECT h.account_id AS hr, t.account_id AS telecalling
       FROM hr_users h JOIN telecaller_users t ON t.email = h.email WHERE h.id = ?`,
    [hrOnly.id],
  );
  check(
    'and the new telecalling profile is on her existing account',
    Boolean(hrOnlyLinks[0]?.hr) && hrOnlyLinks[0]?.hr === hrOnlyLinks[0]?.telecalling,
    hrOnlyLinks,
  );

  /* ------------------------------ a password changed anywhere, everywhere */

  const tcSession = await mobileLogin(mergeEmail, HR_NEWEST);
  must('the merged person holds a telecaller app session', tcSession.status === 200, tcSession.json);

  const hrClient = makeClient(base);
  const hrSession = await hrClient.post('/hr/auth/login', { email: mergeEmail, password: HR_NEWEST, device });
  must('and an HR app session', hrSession.status === 200, hrSession.json);
  hrClient.setToken(String(hrSession.json.accessToken));

  const changed = await hrClient.post('/hr/auth/change-password', { currentPassword: HR_NEWEST, newPassword: CHANGED });
  check('they change their password in the HR app', changed.status === 200, changed.json);
  check(
    'which ends their telecaller app session too',
    (await makeClient(base).post('/mobile/auth/refresh', { refreshToken: tcSession.json.refreshToken })).status === 401,
  );
  check(
    'and the new password is the telecaller app\'s, the old one nowhere',
    (await mobileLogin(mergeEmail, CHANGED)).status === 200 && (await mobileLogin(mergeEmail, HR_NEWEST)).status === 401,
  );

  const tcReset = await admin.post(`/admin/telecalling/employees/${mergeTcId}/password`, { password: RESET_TC });
  check('a telecalling administrator resets it', tcReset.status < 300, tcReset.json);
  check(
    'and the reset password opens the HR app',
    (await hrLogin(mergeEmail, RESET_TC)).status === 200 && (await hrLogin(mergeEmail, CHANGED)).status === 401,
  );
  // A live session in each app (the HR one is the sign-in just above), for the reset to end.
  must('they sign in to the telecaller app again', (await mobileLogin(mergeEmail, RESET_TC)).status === 200);

  const hrReset = await admin.post(`/admin/hr/employees/${mergeHrId}/password`, { password: RESET_HR });
  check(
    'an HR administrator resets it, ending sessions in both apps',
    hrReset.status === 200 && Number(hrReset.json.sessionsRevoked) >= 2,
    hrReset.json,
  );
  const tcClient = makeClient(base);
  const tcAfterHrReset = await tcClient.post('/mobile/auth/login', { email: mergeEmail, password: RESET_HR, device });
  check('and that password opens the telecaller app', tcAfterHrReset.status === 200, tcAfterHrReset.json);
  tcClient.setToken(String(tcAfterHrReset.json.accessToken));

  const tcChanged = await tcClient.post('/mobile/auth/change-password', {
    currentPassword: RESET_HR,
    newPassword: CHANGED_TC,
  });
  check('they change it in the telecaller app', tcChanged.status === 200, tcChanged.json);
  check('and it changes in the HR app', (await hrLogin(mergeEmail, CHANGED_TC)).status === 200);

  /* ------------------- an administrator adding someone who has an account */

  const tcOnlyEmail = `acc.tconly.${tag}@example.test`;
  const tcOnly = await ctx.createSignedInEmployee({
    name: 'Tara Telecaller',
    email: tcOnlyEmail,
    role: 'telecaller',
  });
  const created = await admin.post('/admin/hr/employees', {
    name: 'Tara Telecaller',
    email: tcOnlyEmail,
    password: ADMIN_SET,
    joiningDate: '2024-01-01',
  });
  check(
    'an HR administrator adds a serving telecaller, and is told she already had an account',
    created.status === 201 && created.json.existingAccount === true,
    created.json,
  );
  const createdHrId = Number(created.json.employee?.id);
  check(
    'the password they set is hers in both apps now',
    (await hrLogin(tcOnlyEmail, ADMIN_SET)).status === 200 &&
      (await mobileLogin(tcOnlyEmail, ADMIN_SET)).status === 200 &&
      (await mobileLogin(tcOnlyEmail, SEED_PASSWORD)).status === 401,
  );
  check(
    'and her earlier telecaller app session has ended',
    (await makeClient(base).post('/mobile/auth/refresh', { refreshToken: tcOnly.refreshToken })).status === 401,
  );
  const tcOnlyAccount = await accountOf(tcOnlyEmail);
  check(
    'still one account, now with both profiles',
    (await profilesOf(tcOnlyAccount?.id)).length === 2,
    await profilesOf(tcOnlyAccount?.id),
  );

  const fresh = await admin.post('/admin/hr/employees', {
    name: 'Fresh Person',
    email: `acc.fresh.${tag}@example.test`,
    password: ADMIN_SET,
    joiningDate: '2024-01-01',
  });
  check(
    'a brand-new email is a brand-new account',
    fresh.status === 201 && fresh.json.existingAccount === false,
    fresh.json,
  );

  /* ------------------------------------------- the email is the account's */

  const movedEmail = `acc.moved.${tag}@example.test`;
  const moved = await admin.patch(`/admin/telecalling/employees/${tcOnly.id}`, { email: movedEmail });
  check('a telecalling administrator changes her email', moved.status === 200, moved.json);
  const movedRows = await rows(
    `SELECT (SELECT email FROM accounts WHERE id = ?) AS account,
            (SELECT email FROM hr_users WHERE id = ?) AS hr`,
    [tcOnlyAccount?.id, createdHrId],
  );
  check(
    'and it moves for the whole account, HR profile included',
    movedRows[0]?.account === movedEmail && movedRows[0]?.hr === movedEmail,
    movedRows,
  );
  check(
    'she signs in to the HR app with the new email, not the old',
    (await hrLogin(movedEmail, ADMIN_SET)).status === 200 && (await hrLogin(tcOnlyEmail, ADMIN_SET)).status === 401,
  );

  const taken = await admin.patch(`/admin/telecalling/employees/${tcOnly.id}`, { email: mergeEmail.toUpperCase() });
  check(
    "an email another account holds is refused, even in another app's profile",
    taken.status >= 400 &&
      taken.status < 500 &&
      /already exists|another JMK account/.test(String(taken.json.errors?.email)),
    taken.json,
  );
  const meeraTaken = await admin.patch(`/admin/telecalling/employees/${tcOnly.id}`, {
    email: 'meera.hr@example.test',
  });
  check(
    'including an email only the HR app has',
    meeraTaken.status >= 400 && meeraTaken.status < 500 && /another JMK account/.test(String(meeraTaken.json.errors?.email)),
    meeraTaken.json,
  );

  /* ------------------------------------------------------------- invariant */

  const drift = await count(
    `SELECT COUNT(*) AS n FROM (
        SELECT u.id FROM admin_users u JOIN accounts a ON a.id = u.account_id WHERE u.password_hash <> a.password_hash
        UNION ALL
        SELECT u.id FROM telecaller_users u JOIN accounts a ON a.id = u.account_id WHERE u.password_hash <> a.password_hash
        UNION ALL
        SELECT u.id FROM hr_users u JOIN accounts a ON a.id = u.account_id WHERE u.password_hash <> a.password_hash
     ) AS drifted`,
  );
  check('every linked profile carries exactly its account\'s password', drift === 0, { drift });
}
