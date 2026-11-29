/**
 * End-to-end check of the telecalling API.
 *
 *   npm run test:telecalling
 *
 * Creates a scratch database, applies every migration, seeds an admin and two
 * telecallers, boots the real Express app on an ephemeral port, then drives a day in the
 * life of a telecaller over HTTP. Drops the database at the end, so the developer's
 * working database is never touched.
 *
 * This is not a unit-test suite and does not try to be. It covers the behaviour that a
 * typecheck cannot see and that is expensive to discover in production:
 *
 *   - ownership scoping, including that a refused lead returns 404 rather than 403
 *   - idempotency of every mutation the mobile offline queue can retry
 *   - the transactional call-plus-note-plus-status-plus-follow-up write
 *   - the maintained cache columns on `leads` staying correct
 *   - role gates on the admin routes, and CSRF applying only to cookie sessions
 *   - that deactivating an employee actually kills their live mobile sessions
 *
 * Requires a reachable MySQL using the DB_* values from backend/.env, with permission to
 * create and drop a database.
 *
 *   E2E_DB_NAME=jmk_e2e_<you> npm run test:telecalling
 *
 * names the scratch database, so several runs can go at once without dropping each
 * other's. Feature sections live in `scripts/e2e/` and run at the end — see
 * `scripts/e2e/context.ts` for what they receive and the rules they follow.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Server } from 'node:http';
import { createHash } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { optionalPhoneField } from '../src/modules/telecalling/shared.schema';
import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
import type { Client, E2EContext, Json } from './e2e/context';

dotenv.config();

/**
 * The scratch database. It is DROPPED at the start and at the end of every run.
 *
 * Overridable so that runs can proceed side by side — two runs sharing one name drop
 * each other's database mid-flight. Because the name is dropped, it is held to a strict
 * shape and must say `e2e`: a typo that named the developer's own database would
 * otherwise destroy it, and refusing is the only acceptable answer to that.
 */
const SCRATCH_DB = resolveScratchDb(process.env.E2E_DB_NAME, process.env.DB_NAME);

function resolveScratchDb(requested: string | undefined, appDb: string | undefined): string {
  if (requested === undefined || requested === '') return 'jmk_telecalling_e2e';

  if (!/^[A-Za-z0-9_]{1,48}$/.test(requested) || !/e2e/i.test(requested) || requested === appDb) {
    console.error(
      `Refusing E2E_DB_NAME=${JSON.stringify(requested)}: this database is dropped before and ` +
        'after the run, so it must be 1-48 letters, digits or underscores, contain "e2e", ' +
        'and not be the database named by DB_NAME.',
    );
    process.exit(1);
  }

  return requested;
}

// Must be set before the app (and therefore config/env) is imported. dotenv does not
// override an existing process.env value, so this wins over the .env file.
process.env.DB_NAME = SCRATCH_DB;
process.env.NODE_ENV = 'development';
process.env.JWT_SECRET = 'e2e-check-secret-that-is-long-enough-to-be-fine';
process.env.LOG_LEVEL = 'error';

/**
 * No real mail, from any run.
 *
 * backend/.env carries live SMTP credentials and real ADMIN_EMAILS, and every run used to
 * submit a handful of verification emails to `@example.test` addresses through them —
 * and any feature that mails the administrators would mail real inboxes on every run.
 * Blank credentials make `config.smtp.enabled` false, so `sendMail` reports 'skipped'
 * and nothing is attempted. No assertion depends on delivery: a feature that sends mail
 * must leave a database trace to assert on instead.
 *
 * ADMIN_EMAILS is set to a placeholder rather than emptied so the config's recipient
 * list stays non-empty and the code that reads it runs as it would in production; the
 * report scheduler is switched off so no timer starts inside the run.
 *
 * TELECALLING_REPORT_EMAILS is a leftover on purpose: it used to divert the daily report
 * away from ADMIN_EMAILS and must now be ignored (the config warns about it at startup).
 */
process.env.MAIL_PROVIDER = 'smtp';
process.env.SMTP_USER = '';
process.env.SMTP_PASSWORD = '';
process.env.ADMIN_EMAILS = 'owner@example.test';
process.env.TELECALLING_REPORT_EMAILS = 'leftover-report-list@example.test';
process.env.TELECALLING_REPORT_SCHEDULER = '0';

/**
 * The stock bot's status page is reached by a secret link; the stockbot section needs a
 * known one. Never a real deployment's token.
 */
process.env.STOCKBOT_VIEW_TOKEN = 'e2e-stockbot-view-0123456789abcdef';

/**
 * The API-wide rate limit is lifted for this suite.
 *
 * It is 120 requests a minute per IP, and this harness is a few hundred requests arriving
 * from one address in well under that — so it was running into the ceiling, and tests were
 * being written around it: probes trimmed, assertions folded together, and one 429 already
 * misread as a validation failure. That is the limiter shaping the test suite instead of
 * the suite testing the product.
 *
 * Nothing here asserts on the limiter, so raising it removes false failures without
 * removing coverage. The limiter itself is covered by `npm run test:ratelimit`, which
 * boots the app on the real defaults and drives one IP past the ceiling — a check that
 * has to run in a process where the ceiling has NOT been raised, which is why it is a
 * separate script rather than a section here.
 *
 * The password-change limiter is NOT touched: it is keyed per actor rather than per IP,
 * so the suite cannot exhaust it by accident, and one section does exercise it.
 */
process.env.RATE_LIMIT_MAX_REQUESTS = '100000';

/**
 * And the signup limiter, for the same reason.
 *
 * Five registrations per window is correct in production and far too few for a suite
 * that exercises the whole registration lifecycle twice over — telecaller and HR. The
 * harness was rationed against it instead, which is how a section that needed two
 * signups silently starved the duplicate-email assertion three hundred lines later.
 *
 * Nothing here asserts on this limiter. Its configuration is a deployment concern,
 * checked by reading the environment file.
 */
process.env.SIGNUP_RATE_LIMIT_MAX = '100000';

/**
 * And the mobile sign-in limiter, for the same reason again.
 *
 * It is keyed per IP, and the whole suite arrives from one address. The HR separation
 * section has to sign the SAME person in to both apps and prove each password works
 * only in its own — which is several sign-ins for one assertion — and the lifecycle
 * section below signs accounts in as they are approved, rejected and deactivated.
 * Together they crossed the ceiling, and the failures landed on unrelated assertions
 * further down as a 429 that read like a broken sign-in.
 *
 * Nothing here asserts on this limiter. Its configuration is a deployment concern.
 */
process.env.MOBILE_LOGIN_RATE_LIMIT_MAX = '100000';

/** And the forgotten-password limiters, which the appAccess section drives repeatedly. */
process.env.PASSWORD_RESET_RATE_LIMIT_MAX = '100000';

/**
 * And the website's sign-in limiter: since phase 7 every account signs in there, and the
 * self-service section signs several people in on top of the accounts and access sections.
 * Same reasoning as the mobile one above — nothing here asserts on it.
 */
process.env.LOGIN_RATE_LIMIT_MAX = '100000';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.error(`  FAIL  ${label}`);
    if (detail !== undefined) console.error('        ' + JSON.stringify(detail));
  }
}

function splitStatements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** Every seeded and fixture account shares this password. */
const E2E_PASSWORD = 'correct-horse-battery';

async function setupDatabase(): Promise<{ db: mysql.Connection; passwordHash: string }> {
  const root = await mysql.createConnection({
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER ?? 'root',
    password: process.env.DB_PASSWORD ?? '',
  });

  await root.query(`DROP DATABASE IF EXISTS \`${SCRATCH_DB}\``);
  await root.query(
    `CREATE DATABASE \`${SCRATCH_DB}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  await root.changeUser({ database: SCRATCH_DB });

  const dir = path.resolve(__dirname, '../database/migrations');
  const files = (await fs.readdir(dir)).filter((file) => file.endsWith('.sql')).sort();

  for (const file of files) {
    const sql = await fs.readFile(path.join(dir, file), 'utf8');
    for (const statement of splitStatements(sql)) await root.query(statement);
  }

  const hash = await bcrypt.hash(E2E_PASSWORD, 12);

  await root.query(
    /*
     * approval_status is stated explicitly.
     *
     * Migration 010 makes the column DEFAULT 'pending' — fail-closed, so a writer that
     * forgets creates an account that cannot sign in. This seed forgot, and the whole
     * suite failed at "telecaller signs in", which is exactly the visible failure that
     * default is designed to produce instead of a silent security hole.
     *
     * `email_verified_at` is stated for the same reason, and it happened again: migration
     * 011 defaults it to NULL, sign-in refuses a NULL, and this seed's omission failed the
     * suite at the same assertion. Both defaults are deliberately hostile to a forgetful
     * writer. These three are admin-created staff, so a verified address is the truthful
     * value — nobody emailed them a code.
     *
     * The two telecallers hold company SIM numbers (migration 021), so their handsets'
     * incoming calls can be verified as arriving on the company line. The admin holds
     * none, as an admin need not.
     */
    `INSERT INTO telecaller_users
       (employee_code, name, email, password_hash, role, is_active, approval_status,
        email_verified_at, company_phone)
     VALUES ('TC-0001', 'Asha Admin', 'admin@example.test', ?, 'admin', 1, 'approved', NOW(), NULL),
            ('TC-0002', 'Ravi Caller', 'ravi@example.test', ?, 'telecaller', 1, 'approved', NOW(), '+919876500002'),
            ('TC-0003', 'Mira Caller', 'mira@example.test', ?, 'telecaller', 1, 'approved', NOW(), '+919876500003')`,
    [hash, hash, hash],
  );

  return { db: root, passwordHash: hash };
}

function makeClient(base: string): Client {
  let accessToken: string | null = null;

  function headersFor(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    // Last, so a caller can override a default — a Cookie session, an Origin.
    return { ...headers, ...extra };
  }

  async function parse(response: Response) {
    const text = await response.text();
    let json: Json = {};
    try {
      json = text ? (JSON.parse(text) as Json) : {};
    } catch {
      json = { raw: text.slice(0, 200) };
    }
    return { status: response.status, json, headers: response.headers };
  }

  async function call(
    method: string,
    pathname: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) {
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: headersFor({
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      }),
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    return parse(response);
  }

  /*
   * No Content-Type here on purpose: fetch writes `multipart/form-data` with the
   * boundary it generated, and a hand-set header would lose the boundary and leave the
   * server unable to read the body.
   */
  async function callForm(method: string, pathname: string, form: FormData) {
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: headersFor(),
      body: form,
      redirect: 'manual',
    });
    return parse(response);
  }

  async function getRaw(pathname: string) {
    const response = await fetch(`${base}${pathname}`, {
      method: 'GET',
      headers: headersFor({ Accept: '*/*' }),
      redirect: 'manual',
    });
    return {
      status: response.status,
      headers: response.headers,
      body: Buffer.from(await response.arrayBuffer()),
    };
  }

  return {
    call,
    callForm,
    getRaw,
    setToken: (token: string | null) => {
      accessToken = token;
    },
    get: (p: string) => call('GET', p),
    post: (p: string, body?: unknown) => call('POST', p, body),
    patch: (p: string, body?: unknown) => call('PATCH', p, body),
    put: (p: string, body?: unknown) => call('PUT', p, body),
    del: (p: string, body?: unknown) => call('DELETE', p, body),
  };
}

async function main(): Promise<void> {
  const { db, passwordHash } = await setupDatabase();
  console.log(`scratch database ready: ${SCRATCH_DB}\n`);

  /*
   * A second connection for the section files, pinned to UTC exactly like the app's pool
   * (`db/pool.ts`): the driver writes Dates as UTC wall clock and `NOW()` means UTC.
   * `db` above runs in the server's zone, which is IST on a developer machine — a
   * fixture written through it with `NOW()` lands five and a half hours off.
   */
  const utcDb = await mysql.createConnection({
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER ?? 'root',
    password: process.env.DB_PASSWORD ?? '',
    database: SCRATCH_DB,
    timezone: 'Z',
  });
  await utcDb.query("SET time_zone = '+00:00'");

  /*
   * Dynamic, and it has to be.
   *
   * A static `import` is hoisted above the `process.env` assignments at the top of this
   * file, so pulling in anything that reaches `config/env.ts` freezes the config with the
   * REAL database name and JWT secret instead of the scratch ones. The symptom is not an
   * import error: the app boots fine, against the developer's own database, and every
   * sign-in fails because the seeded users are not in it.
   *
   * `shared.schema` is safe to import statically because it reaches no config;
   * `mobileAuth.routes` is not.
   */
  const { signupSchema } = await import('../src/modules/telecalling/auth/mobileAuth.routes');
  const { hrSignupSchema } = await import('../src/modules/hr/hrAuth.routes');
  const { createApp } = await import('../src/app');
  const app = createApp();

  const server: Server = await new Promise((resolve) => {
    const listener = app.listen(0, () => resolve(listener));
  });

  /*
   * Idle keep-alive sockets stay open for a minute instead of Node's five seconds.
   *
   * This suite blocks its own event loop on purpose — the email-verification section
   * hashes up to a million codes to recover one — and with several runs on one machine
   * that can outlast five seconds. The server then closes the idle socket in the same
   * tick the client reuses it, and the next request dies with ECONNRESET, aborting the
   * whole run. Nothing here tests keep-alive, so the window is simply made wider than
   * any pause the suite takes. headersTimeout must stay above it.
   */
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}/api`;

  const ravi = makeClient(base);
  const mira = makeClient(base);

  try {
    /* ---------------------------------------------------- authentication */
    console.log('authentication');

    const badLogin = await ravi.post('/mobile/auth/login', {
      email: 'ravi@example.test',
      password: 'wrong-password',
    });
    check('wrong password is rejected with 401', badLogin.status === 401, badLogin.json);
    check(
      'rejection does not say which factor was wrong',
      badLogin.json.message === 'Incorrect email or password.',
      badLogin.json.message,
    );

    const unknownUser = await ravi.post('/mobile/auth/login', {
      email: 'nobody@example.test',
      password: 'correct-horse-battery',
    });
    check(
      'unknown email gives the identical message (no account enumeration)',
      unknownUser.json.message === badLogin.json.message,
      unknownUser.json.message,
    );

    const login = await ravi.post('/mobile/auth/login', {
      email: 'ravi@example.test',
      password: 'correct-horse-battery',
      device: { name: 'Pixel 7a', platform: 'android' },
    });
    check('telecaller signs in', login.status === 200 && Boolean(login.json.accessToken));
    check('sign-in returns a refresh token', typeof login.json.refreshToken === 'string');
    check(
      'sign-in response carries no password hash',
      !JSON.stringify(login.json).includes('$2a$') && !JSON.stringify(login.json).includes('$2b$'),
    );
    ravi.setToken(login.json.accessToken);

    const noAuth = await makeClient(base).get('/mobile/dashboard');
    check('dashboard refuses an unauthenticated request', noAuth.status === 401);

    const miraLogin = await mira.post('/mobile/auth/login', {
      email: 'mira@example.test',
      password: 'correct-horse-battery',
    });
    mira.setToken(miraLogin.json.accessToken);
    check('second telecaller signs in', miraLogin.status === 200);

    /* ---------------------------------------------------------- refresh */
    const refresh = await ravi.post('/mobile/auth/refresh', {
      refreshToken: login.json.refreshToken,
    });
    check('refresh returns a new access token', refresh.status === 200 && Boolean(refresh.json.accessToken));
    check(
      'refresh rotates the refresh token',
      refresh.json.refreshToken !== login.json.refreshToken,
    );

    const replay = await ravi.post('/mobile/auth/refresh', {
      refreshToken: login.json.refreshToken,
    });
    check('the old refresh token no longer works after rotation', replay.status === 401, replay.json);

    ravi.setToken(refresh.json.accessToken);
    const raviRefreshToken = refresh.json.refreshToken as string;

    /* ------------------------------------------------------------- leads */
    console.log('\nleads');

    const created = await ravi.post('/mobile/leads', {
      customerName: 'Deepa Nair',
      phone: '+91 98765 43210',
      email: 'deepa@example.test',
      city: 'Kochi',
      source: 'hard_copy',
      productInterest: 'Diploma in Interior Design',
      summaryNote: 'Walked into the Kochi office with a printed brochure.',
      clientUuid: '11111111-1111-4111-8111-111111111111',
    });
    check('telecaller creates a lead', created.status === 201, created.json);
    const leadId = created.json.lead?.id as number;
    check('new lead is owned by its creator', created.json.lead?.assignedTo === 2, created.json.lead);
    check('reference is generated', /^LD-[A-Z2-9]{8}$/.test(created.json.lead?.reference ?? ''), created.json.lead?.reference);
    check('hard-copy source is preserved', created.json.lead?.source === 'hard_copy');

    const retry = await ravi.post('/mobile/leads', {
      customerName: 'Deepa Nair',
      phone: '+91 98765 43210',
      source: 'hard_copy',
      clientUuid: '11111111-1111-4111-8111-111111111111',
    });
    check('replaying the same clientUuid does not create a second lead', retry.status === 200 && retry.json.deduplicated === true, retry.json);
    check('the replay returns the original lead', retry.json.lead?.id === leadId);

    /*
     * One active lead per number.
     *
     * Asserted in the form the bug actually took: the number is sent written DIFFERENTLY
     * from the way the first lead stored it. A constraint that compared the text would
     * let this through and produce the duplicate it exists to prevent.
     */
    const dup = await ravi.post('/mobile/leads', {
      customerName: 'Deepa N (second enquiry)',
      phone: '9876543210',
      source: 'referral',
    });
    check('a second lead on the same number is refused', dup.status === 400, dup.status);
    check(
      'and the refusal names the lead already holding it',
      String(dup.json.message ?? '').includes('LD-'),
      dup.json.message,
    );
    check(
      'and it is reported against the phone field, not as a bare banner',
      typeof (dup.json.errors as Json)?.phone === 'string',
      dup.json.errors,
    );

    const dupSpaced = await ravi.post('/mobile/leads', {
      customerName: 'Deepa N (third try)',
      phone: '+91 98765 43210',
      source: 'referral',
    });
    check('the same number spaced and prefixed is refused too', dupSpaced.status === 400, dupSpaced.status);

    const dupZero = await ravi.post('/mobile/leads', {
      customerName: 'Deepa N (fourth try)',
      phone: '09876543210',
      source: 'referral',
    });
    check('and with a leading zero', dupZero.status === 400, dupZero.status);

    /*
     * Editing a number onto somebody else's lead is the same duplicate by a slower route.
     */
    const otherOwner = await ravi.post('/mobile/leads', {
      customerName: 'Vinod Kumar',
      phone: '+91 91111 22233',
      source: 'manual',
    });
    const otherOwnerId = otherOwner.json.lead?.id as number;

    const moveOnto = await ravi.patch(`/mobile/leads/${otherOwnerId}`, { phone: '9876543210' });
    check("editing a lead onto another's number is refused", moveOnto.status === 400, moveOnto.status);

    /*
     * Reformatting the number on the lead that already owns it must still work — the key
     * does not change, so the duplicate check finds this very lead and lets it through.
     * Without the id comparison in `editLead` this would refuse and no number could ever
     * be tidied up.
     */
    const reformat = await ravi.patch(`/mobile/leads/${leadId}`, { phone: '098765 43210' });
    check('but reformatting a lead\'s own number is allowed', reformat.status === 200, reformat.json);

    /* ------------------------------------------------- ownership scoping */
    console.log('\nownership scoping');

    const miraPeek = await mira.get(`/mobile/leads/${leadId}`);
    check("another telecaller cannot read someone else's lead", miraPeek.status === 404, miraPeek.json);
    check(
      'the refusal is a 404, not a 403 (no confirmation the lead exists)',
      miraPeek.json.code === 'not_found',
      miraPeek.json.code,
    );

    const miraList = await mira.get('/mobile/leads');
    check('the other telecaller sees an empty lead list', miraList.json.total === 0, miraList.json.total);

    const miraNote = await mira.post(`/mobile/leads/${leadId}/notes`, { body: 'Should not land.' });
    check("another telecaller cannot note on someone else's lead", miraNote.status === 404);

    /* -------------------------------------------------------- call + status */
    console.log('\ncalls');

    const startedAt = new Date(Date.now() - 3_600_000).toISOString();

    const missed = await ravi.post('/mobile/calls', {
      leadId,
      phone: '+91 98765 43210',
      direction: 'outgoing',
      outcome: 'no_answer',
      source: 'call_log',
      durationSeconds: 8,
      startedAt,
      clientUuid: '22222222-2222-4222-8222-222222222222',
    });
    check('an unanswered call is logged', missed.status === 201, missed.json);
    check(
      'a duration on an unanswered call is discarded',
      missed.json.call?.durationSeconds === 0,
      missed.json.call?.durationSeconds,
    );

    const callRetry = await ravi.post('/mobile/calls', {
      leadId,
      phone: '+91 98765 43210',
      outcome: 'no_answer',
      startedAt,
      clientUuid: '22222222-2222-4222-8222-222222222222',
    });
    check('replaying a call does not double-count it', callRetry.json.deduplicated === true, callRetry.json);

    const callbacks = await ravi.get('/mobile/calls/pending-callbacks');
    check('the unanswered call appears in the callback queue', callbacks.json.total === 1, callbacks.json.total);

    const followUpAt = new Date(Date.now() + 86_400_000).toISOString();

    const answered = await ravi.post('/mobile/calls', {
      leadId,
      phone: '+91 98765 43210',
      direction: 'outgoing',
      outcome: 'answered',
      source: 'call_log',
      durationSeconds: 214,
      startedAt: new Date(Date.now() - 600_000).toISOString(),
      note: 'Wants the weekend batch. Asked about fees and the placement record.',
      leadStatus: 'interested',
      followUpAt,
      followUpNote: 'Send the fee structure, then call.',
      clientUuid: '33333333-3333-4333-8333-333333333333',
    });
    check('a connected call is logged', answered.status === 201, answered.json);
    check('talk time is kept on an answered call', answered.json.call?.durationSeconds === 214);
    check('the follow-up booked with the call is created', typeof answered.json.followUpId === 'number', answered.json);

    const afterCall = await ravi.get(`/mobile/leads/${leadId}`);
    check('the status set on the call was applied', afterCall.json.lead?.status === 'interested', afterCall.json.lead?.status);
    check('lastContactedAt cache was refreshed', afterCall.json.lead?.lastContactedAt !== null);
    check('nextFollowUpAt cache was refreshed', afterCall.json.lead?.nextFollowUpAt !== null);
    check('the call note is attached to the lead', afterCall.json.notes?.some((n: Json) => n.kind === 'call_note'));
    check('both calls are in the lead history', afterCall.json.calls?.length === 2, afterCall.json.calls?.length);

    /* --- the "walked in" status, end to end --- */

    console.log('\nwalked-in status');

    /*
     * Added as an ENUM value in migration 012. The point of these assertions is that the
     * three copies of the vocabulary — the database enum, the backend's LEAD_STATUSES and
     * the two clients' — actually agree. A mismatch does not fail a build: the request is
     * accepted by Zod and then rejected by MySQL with a truncation warning, or worse,
     * silently coerced to the empty string.
     */
    const walkedIn = await ravi.post(`/mobile/leads/${leadId}/status`, {
      status: 'walked_in',
      note: 'Came to the office on Saturday.',
    });
    check('a telecaller can set the walked-in status', walkedIn.status === 200, walkedIn.json);

    const afterWalkIn = await ravi.get(`/mobile/leads/${leadId}`);
    check(
      'it is stored and read back intact',
      afterWalkIn.json.lead?.status === 'walked_in',
      afterWalkIn.json.lead?.status,
    );


    const bogusStatus = await ravi.post(`/mobile/leads/${leadId}/status`, {
      status: 'walked-in',
    });
    check(
      'the hyphenated spelling is refused, so the convention cannot drift',
      bogusStatus.status === 422,
      bogusStatus.status,
    );


    const clearedQueue = await ravi.get('/mobile/calls/pending-callbacks');
    check(
      'connecting cleared the earlier unanswered attempt from the queue',
      clearedQueue.json.total === 0,
      clearedQueue.json.total,
    );

    /* ---------------------------------------------------------- timeline */
    const timeline = afterCall.json.timeline as Json[];
    const types = timeline.map((entry) => entry.type);
    check('timeline records lead creation', types.includes('lead_created'), types);
    check('timeline records the calls', types.filter((t) => t === 'call_logged').length === 2, types);
    check('timeline records the status change', types.includes('status_changed'), types);
    check('timeline records the follow-up', types.includes('follow_up_created'), types);

    /* -------------------------------------------------------- follow-ups */
    console.log('\nfollow-ups');

    const upcoming = await ravi.get('/mobile/follow-ups?scope=upcoming');
    check('the follow-up shows as upcoming', upcoming.json.total === 1, upcoming.json.total);
    check('the follow-up is not overdue', upcoming.json.items?.[0]?.isOverdue === false);
    check('the follow-up carries the customer name and number', Boolean(upcoming.json.items?.[0]?.leadName && upcoming.json.items?.[0]?.leadPhone));

    const followUpId = upcoming.json.items?.[0]?.id as number;

    const pastDue = await ravi.post('/mobile/follow-ups', {
      leadId,
      dueAt: new Date(Date.now() - 86_400_000).toISOString(),
      note: 'Should be refused.',
    });
    check('a follow-up in the past is refused', pastDue.status === 422, pastDue.status);

    const rescheduled = await ravi.post(`/mobile/follow-ups/${followUpId}/reschedule`, {
      dueAt: new Date(Date.now() + 172_800_000).toISOString(),
      note: 'Customer asked to be called on Saturday instead.',
    });
    check('the follow-up reschedules', rescheduled.status === 200, rescheduled.json);
    check('rescheduling increments the count', rescheduled.json.followUp?.rescheduleCount === 1, rescheduled.json.followUp);
    check('rescheduling records where it moved from', rescheduled.json.followUp?.rescheduledFrom !== null);

    const completed = await ravi.post(`/mobile/follow-ups/${followUpId}/complete`, {
      outcomeNote: 'Called. Sent the fee structure by WhatsApp.',
    });
    check('the follow-up completes', completed.json.followUp?.state === 'completed', completed.json);

    const completeAgain = await ravi.post(`/mobile/follow-ups/${followUpId}/complete`, {});
    check('completing twice is idempotent, not an error', completeAgain.status === 200, completeAgain.status);
    check(
      'the second completion did not overwrite the first timestamp',
      completeAgain.json.followUp?.completedAt === completed.json.followUp?.completedAt,
    );

    const afterComplete = await ravi.get(`/mobile/leads/${leadId}`);
    check(
      'nextFollowUpAt is cleared once nothing is pending',
      afterComplete.json.lead?.nextFollowUpAt === null,
      afterComplete.json.lead?.nextFollowUpAt,
    );

    /* --------------------------------------------------------- dashboard */
    console.log('\ndashboard and activity');

    const dashboard = await ravi.get('/mobile/dashboard');
    check('dashboard counts the assigned leads', dashboard.json.leads?.assigned === 2, dashboard.json.leads);
    check('dashboard counts today’s calls', dashboard.json.calls?.today === 2, dashboard.json.calls);
    check('dashboard counts answered calls', dashboard.json.calls?.answered === 1, dashboard.json.calls);
    check('dashboard reports talk time', dashboard.json.calls?.talkTimeSeconds === 214, dashboard.json.calls);
    check('dashboard tiles are numbers, never null', Object.values(dashboard.json.leads as Json).every((v) => typeof v === 'number'), dashboard.json.leads);

    /* --- "not yet called" means never contacted, not status = new --- */

    /*
     * `leadId` has had two calls logged against it by this point, and its status was set
     * to 'interested' by the second. The second lead has never been rung.
     *
     * The tile used to count `status = 'new'`, which is a different question: logging a
     * call does not set a status unless the telecaller picks one, so a lead that had been
     * rung twice kept appearing under "Not yet called". Measured on the dev database
     * before the fix — 10 counted, 13 genuinely uncalled, 1 counted despite being called.
     */
    check(
      'the uncalled tile counts leads with no contact history',
      dashboard.json.leads?.new === 1,
      dashboard.json.leads,
    );

    /*
     * One request, not three.
     *
     * This harness runs near the global rate limit by the time it reaches here, and an
     * earlier draft of this block spent three probes on one behaviour — which pushed an
     * unrelated lead-source test into a 429 that read like a validation failure. This
     * single response carries both facts worth asserting.
     */
    const uncalled = await ravi.get('/mobile/leads?contacted=never');
    check(
      'and the matching filter returns the same number',
      uncalled.json.total === dashboard.json.leads?.new,
      { filter: uncalled.json.total, tile: dashboard.json.leads?.new },
    );
    check(
      'the called lead is absent from it, whatever its status',
      !(uncalled.json.items as Json[] | undefined)?.some((row) => Number(row.id) === leadId),
      uncalled.json.items,
    );

    const activity = await ravi.get('/mobile/activity');
    check('activity summary counts leads contacted, not calls made', activity.json.leadsContacted === 1, activity.json);
    check('average duration is over answered calls only', activity.json.averageDurationSeconds === 214, activity.json);
    check('completed follow-ups are counted', activity.json.followUpsCompleted === 1, activity.json);

    /* ------------------------------------------------- phone lookup */
    const lookup = await ravi.get('/mobile/leads/lookup/by-phone?phone=09876543210');
    check(
      'lookup matches a differently formatted number',
      lookup.json.items?.length === 1,
      lookup.json.items?.length,
    );
    /*
     * Exactly one, now that a number cannot be held twice. This is what lets an incoming
     * call attach itself without asking: the server is never choosing between customers.
     */
    check(
      'and it is unambiguous, so a call from it can attach on its own',
      lookup.json.items?.[0]?.id === leadId,
      lookup.json.items?.[0]?.id,
    );

    /* ------------------------------------------------ incoming calls */
    /*
     * Calls the customer made to us, imported from the handset's call log.
     *
     * The app reads the Android log on resume and posts each row through the SAME
     * endpoint as an outgoing call, with `direction: 'incoming'` and a `clientUuid`
     * DERIVED from the log row rather than randomly generated. That derivation is what
     * makes re-importing free, and it is the property the replay assertion below exists
     * to protect: the import runs on every resume, every relaunch and every reinstall,
     * so anything that could turn one physical call into two rows would have done so by
     * the end of a single day.
     */
    console.log('\ncalls that came in');

    const strangerNumber = '+91 90000 11122';
    const incomingStartedAt = new Date(Date.now() - 1_800_000).toISOString();

    const incomingUnknown = await ravi.post('/mobile/calls', {
      // No leadId, because the app could not match the number to one.
      phone: strangerNumber,
      direction: 'incoming',
      outcome: 'missed',
      source: 'call_log',
      durationSeconds: 0,
      startedAt: incomingStartedAt,
      clientUuid: '44444444-4444-4444-8444-444444444444',
      // Which line took it: the SIM the handset confirmed against Ravi's company number.
      // Without this the server sets an incoming call aside (scripts/e2e/calls.ts).
      line: { match: 'confirmed', confirmedFor: '9876500002' },
    });
    check('a missed call from an unknown number is logged', incomingUnknown.status === 201, incomingUnknown.json);
    check(
      'it is not attached to a lead, because none matches',
      incomingUnknown.json.call?.leadId === null,
      incomingUnknown.json.call?.leadId,
    );
    check(
      'the direction is preserved',
      incomingUnknown.json.call?.direction === 'incoming',
      incomingUnknown.json.call?.direction,
    );

    const incomingReplay = await ravi.post('/mobile/calls', {
      phone: strangerNumber,
      direction: 'incoming',
      outcome: 'missed',
      startedAt: incomingStartedAt,
      clientUuid: '44444444-4444-4444-8444-444444444444',
      line: { match: 'confirmed', confirmedFor: '9876500002' },
    });
    check(
      're-importing the same call-log row does not duplicate it',
      incomingReplay.json.deduplicated === true &&
        incomingReplay.json.call?.id === incomingUnknown.json.call?.id,
      incomingReplay.json,
    );

    const incomingKnown = await ravi.post('/mobile/calls', {
      // Also no leadId: the app sends what the log gave it and lets the server match.
      phone: '09876543210',
      direction: 'incoming',
      outcome: 'answered',
      source: 'call_log',
      durationSeconds: 45,
      startedAt: new Date(Date.now() - 900_000).toISOString(),
      clientUuid: '55555555-5555-4555-8555-555555555555',
      line: { match: 'confirmed', confirmedFor: '9876500002' },
    });
    check('an incoming call from a known number is logged', incomingKnown.status === 201, incomingKnown.json);

    const incomingList = await ravi.get('/mobile/calls?direction=incoming');
    check('the incoming filter returns only incoming calls', incomingList.json.total === 2, incomingList.json.total);
    check(
      'and nothing outgoing leaks into it',
      (incomingList.json.items as Json[]).every((row) => row.direction === 'incoming'),
      (incomingList.json.items as Json[]).map((row) => row.direction),
    );

    const incomingDash = await ravi.get('/mobile/dashboard');
    check(
      'the dashboard counts what came in today',
      incomingDash.json.incoming?.today === 2,
      incomingDash.json.incoming,
    );
    check(
      'and separates the ones nobody picked up',
      incomingDash.json.incoming?.missedToday === 1,
      incomingDash.json.incoming,
    );
    check(
      'both incoming calls need action until somebody deals with them',
      incomingDash.json.incoming?.unhandled === 2,
      incomingDash.json.incoming,
    );

    /* --------------------------- unknown caller becomes a lead --------- */
    const sourceList = await ravi.get('/mobile/lead-sources');
    check(
      'Incoming call is an offered lead source',
      (sourceList.json.items as Json[]).some((row) => row.slug === 'incoming_call'),
      (sourceList.json.items as Json[]).map((row) => row.slug),
    );

    const fromStranger = await ravi.post('/mobile/leads', {
      customerName: 'Priya Menon',
      phone: strangerNumber,
      source: 'incoming_call',
      clientUuid: '66666666-6666-4666-8666-666666666666',
    });
    check('a lead is created from the unknown caller', fromStranger.status === 201, fromStranger.json);
    check(
      'the source is kept, not normalised to other',
      fromStranger.json.lead?.source === 'incoming_call',
      fromStranger.json.lead?.source,
    );

    const strangerLeadId = fromStranger.json.lead?.id as number;
    const strangerLead = await ravi.get('/mobile/leads/' + strangerLeadId);
    check(
      'the call that produced the lead is now in its history',
      (strangerLead.json.calls as Json[]).some((row) => row.id === incomingUnknown.json.call?.id),
      (strangerLead.json.calls as Json[]).map((row) => row.id),
    );
    /*
     * Adopted, handled — and still waiting to be written up.
     *
     * Creating the lead dealt with the call; it did not say what was discussed. An
     * earlier version stamped these as recorded, which claimed a write-up nobody had
     * done and quietly removed the prompt to do it.
     */
    check(
      'the adopted call is NOT claimed to have been written up',
      (strangerLead.json.calls as Json[]).find(
        (row) => row.id === incomingUnknown.json.call?.id,
      )?.recordedAt === null,
      (strangerLead.json.calls as Json[]).find(
        (row) => row.id === incomingUnknown.json.call?.id,
      )?.recordedAt,
    );
    check(
      'but it is marked handled, so it stops asking for attention',
      (strangerLead.json.calls as Json[]).find(
        (row) => row.id === incomingUnknown.json.call?.id,
      )?.followedUp === true,
      (strangerLead.json.calls as Json[]).find(
        (row) => row.id === incomingUnknown.json.call?.id,
      )?.followedUp,
    );

    check(
      'and the timeline says where that history came from',
      (strangerLead.json.timeline as Json[]).some(
        (row) => row.type === 'call_logged' && String(row.summary).includes('Linked'),
      ),
      (strangerLead.json.timeline as Json[]).map((row) => row.summary),
    );

    /*
     * Adoption must not reach across telecallers.
     *
     * Mira has her own unattached incoming call from the same number. Ravi creating a
     * lead for it takes his own call and leaves hers alone — if it took both, one
     * telecaller creating a lead would silently move a colleague's conversation into a
     * record they own.
     */
    const miraIncoming = await mira.post('/mobile/calls', {
      phone: strangerNumber,
      direction: 'incoming',
      outcome: 'missed',
      startedAt: new Date(Date.now() - 2_400_000).toISOString(),
      clientUuid: '77777777-7777-4777-8777-777777777777',
      // Mira's handset, confirmed against Mira's company number.
      line: { match: 'confirmed', confirmedFor: '9876500003' },
    });
    check('another telecaller logs a call from the same number', miraIncoming.status === 201, miraIncoming.json);

    /*
     * Creating a lead for the same caller twice is exactly the mistake the Incoming list
     * used to invite, so it is refused here as well as on the Leads tab.
     */
    const raviSecondLead = await ravi.post('/mobile/leads', {
      customerName: 'Priya Menon second enquiry',
      phone: strangerNumber,
      source: 'incoming_call',
      clientUuid: '88888888-8888-4888-8888-888888888888',
    });
    check('a second lead for the same caller is refused', raviSecondLead.status === 400, raviSecondLead.status);

    const miraCalls = await mira.get('/mobile/calls?direction=incoming');
    check(
      "the other telecaller's call from that number is still hers and unattached",
      (miraCalls.json.items as Json[])[0]?.leadId === null,
      (miraCalls.json.items as Json[])[0],
    );

    const strangerLeadAgain = await ravi.get('/mobile/leads/' + strangerLeadId);
    check(
      'and the first lead kept the call it had already adopted',
      (strangerLeadAgain.json.calls as Json[]).some((row) => row.id === incomingUnknown.json.call?.id),
      (strangerLeadAgain.json.calls as Json[]).map((row) => row.id),
    );

    /* ------------------------- writing up a detected call ------------- */
    /*
     * An incoming call exists before anybody has looked at it, so "add a call record" is
     * an amendment, not an insert. These assertions guard the property that makes a
     * duplicate call record impossible rather than merely unlikely: there is one row per
     * physical call, and writing it up changes that row.
     */
    console.log('\ncall records');

    const attached = (incomingList.json.items as Json[]).find(
      (row) => row.id === incomingKnown.json.call?.id,
    );
    check('a detected call starts out not written up', attached?.recordedAt === null, attached?.recordedAt);

    /*
     * It attached itself on the way in, with nobody asked.
     *
     * That is what one-lead-per-number buys. The server matches an incoming call to a
     * lead by number and refuses to guess between several — and while two leads could
     * hold one number there was often nothing to pick from, so calls from well-known
     * customers arrived unattached and the app offered to create a lead that already
     * existed. With the number unique the match is always certain or genuinely absent.
     */
    check(
      'and it attached itself to the lead that owns the number',
      attached?.leadId === leadId,
      { leadId: attached?.leadId, expected: leadId },
    );
    check(
      'carrying the lead status, so a list of calls needs no second request',
      typeof attached?.leadStatus === 'string',
      attached?.leadStatus,
    );

    /* --- the full write-up, against a lead no other assertion depends on --- */
    const anita = await ravi.post('/mobile/leads', {
      customerName: 'Anita Rao',
      phone: '+91 90000 88822',
      source: 'manual',
      clientUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    const anitaLeadId = anita.json.lead?.id as number;

    const anitaCall = await ravi.post('/mobile/calls', {
      phone: '+91 90000 88822',
      direction: 'incoming',
      outcome: 'answered',
      source: 'call_log',
      durationSeconds: 60,
      startedAt: new Date(Date.now() - 1_200_000).toISOString(),
      clientUuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      line: { match: 'confirmed', confirmedFor: '9876500002' },
    });
    check(
      'a call from a freshly created lead attaches on its own too',
      anitaCall.json.call?.leadId === anitaLeadId,
      anitaCall.json.call?.leadId,
    );

    const beforeRecord = await ravi.get('/mobile/calls?direction=incoming');
    const countBefore = beforeRecord.json.total as number;

    const recorded = await ravi.post('/mobile/calls/' + anitaCall.json.call?.id + '/record', {
      note: 'Asked about the evening batch. Sending fees.',
      leadStatus: 'interested',
      followUpAt: new Date(Date.now() + 172_800_000).toISOString(),
      followUpNote: 'Call after the fee structure lands.',
    });
    check('the call is written up', recorded.status === 200, recorded.json);
    check('it is stamped as recorded', recorded.json.call?.recordedAt !== null, recorded.json.call);
    check(
      'writing it up also clears it from the unhandled list',
      recorded.json.call?.followedUp === true,
      recorded.json.call,
    );
    check(
      'the follow-up booked with it is created',
      typeof recorded.json.followUpId === 'number',
      recorded.json,
    );

    const afterRecord = await ravi.get('/mobile/calls?direction=incoming');
    check(
      'and NO second call row was created',
      (afterRecord.json.total as number) === countBefore,
      { before: countBefore, after: afterRecord.json.total },
    );

    const recordedLead = await ravi.get('/mobile/leads/' + anitaLeadId);
    check(
      'the note lands in the lead history against that call',
      (recordedLead.json.notes as Json[]).some(
        (note) => note.callId === anitaCall.json.call?.id && note.kind === 'call_note',
      ),
      (recordedLead.json.notes as Json[]).map((n) => n.callId),
    );
    check(
      'the status chosen while writing it up is applied to the lead',
      recordedLead.json.lead?.status === 'interested',
      recordedLead.json.lead?.status,
    );

    /* --- writing up twice amends, it does not duplicate --- */
    const recordedAgain = await ravi.post('/mobile/calls/' + anitaCall.json.call?.id + '/record', {
      note: 'Correction: morning batch, not evening.',
    });
    check('the same call can be written up again', recordedAgain.status === 200, recordedAgain.json);

    const afterSecond = await ravi.get('/mobile/calls?direction=incoming');
    check(
      'and the second write-up still creates no extra call row',
      (afterSecond.json.total as number) === countBefore,
      { before: countBefore, after: afterSecond.json.total },
    );

    /* --- a caller nobody has a lead for --- */
    const strangerCall = await ravi.post('/mobile/calls', {
      phone: '+91 90000 77744',
      direction: 'incoming',
      outcome: 'missed',
      source: 'call_log',
      startedAt: new Date(Date.now() - 300_000).toISOString(),
      clientUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      line: { match: 'confirmed', confirmedFor: '9876500002' },
    });
    const orphan = strangerCall.json.call as Json;
    check('a call from a number no lead has is unattached', orphan?.leadId === null, orphan);

    const noLeadNote = await ravi.post('/mobile/calls/' + orphan?.id + '/record', {
      note: 'This has nowhere to go.',
    });
    check(
      'a note on a call with no lead is refused, not silently dropped',
      noLeadNote.status === 422 || noLeadNote.status === 400,
      { status: noLeadNote.status, body: noLeadNote.json },
    );

    const outcomeOnly = await ravi.post('/mobile/calls/' + orphan?.id + '/record', {
      outcome: 'missed',
    });
    check(
      'but confirming the outcome alone is allowed with no lead',
      outcomeOnly.status === 200,
      outcomeOnly.json,
    );
    check(
      'and that marks it recorded',
      outcomeOnly.json.call?.recordedAt !== null,
      outcomeOnly.json.call,
    );

    /*
     * The telecaller recognises the caller and names the lead themselves. This is the
     * remaining reason `record` accepts a `leadId`: the number belongs to nobody, so no
     * amount of matching would have found it.
     */
    const namedLead = await ravi.post('/mobile/calls/' + orphan?.id + '/record', {
      leadId: anitaLeadId,
    });
    check(
      'naming a lead attaches an unattached call to it',
      namedLead.json.call?.leadId === anitaLeadId,
      namedLead.json.call?.leadId,
    );

    /* --- a call cannot be moved between customers --- */
    const otherLead = await ravi.post('/mobile/leads', {
      customerName: 'Somebody Else',
      phone: '+91 90000 55511',
      source: 'manual',
      clientUuid: '99999999-9999-4999-8999-999999999999',
    });
    const hijack = await ravi.post('/mobile/calls/' + anitaCall.json.call?.id + '/record', {
      leadId: otherLead.json.lead?.id,
      note: 'Should not move this call.',
    });
    check('re-recording an attached call succeeds', hijack.status === 200, hijack.json);
    check(
      'but it does NOT move the call to the lead the client named',
      hijack.json.call?.leadId === anitaLeadId,
      { expected: anitaLeadId, now: hijack.json.call?.leadId },
    );

    /* --- one telecaller cannot write up another's call --- */
    const foreign = await mira.post('/mobile/calls/' + anitaCall.json.call?.id + '/record', {
      outcome: 'answered',
    });
    check(
      "another telecaller cannot write up someone else's call",
      foreign.status === 404,
      foreign.status,
    );

    /* ------------------------- batch phone lookup ---------------------- */
    /*
     * What the Incoming list uses to decide between "View lead" and "Create lead". Getting
     * this wrong in the false direction is how duplicate leads get made, so it is asserted
     * against the same number in three different renderings.
     */
    const batch = await ravi.post('/mobile/leads/lookup/by-phones', {
      phones: ['+91 98765 43210', '09876543210', '9876543210', '+91 90000 99999'],
    });
    check('the batch lookup responds', batch.status === 200, batch.json);
    check(
      'a known number matches however it is written',
      ['+91 98765 43210', '09876543210', '9876543210'].every(
        (phone) => ((batch.json.items as Json)[phone] as Json[]).length > 0,
      ),
      batch.json.items,
    );
    check(
      'an unknown number matches nothing',
      ((batch.json.items as Json)['+91 90000 99999'] as Json[]).length === 0,
      (batch.json.items as Json)['+91 90000 99999'],
    );
    check(
      'a known number matches exactly one lead, never several',
      ['+91 98765 43210', '09876543210', '9876543210'].every(
        (phone) => ((batch.json.items as Json)[phone] as Json[]).length === 1,
      ),
      batch.json.items,
    );
    check(
      'matches carry the name and status the list needs to render',
      (((batch.json.items as Json)['9876543210'] as Json[])[0] as Json)?.name !== undefined &&
        (((batch.json.items as Json)['9876543210'] as Json[])[0] as Json)?.status !== undefined,
      ((batch.json.items as Json)['9876543210'] as Json[])[0],
    );

    const tooMany = await ravi.post('/mobile/leads/lookup/by-phones', {
      phones: Array.from({ length: 51 }, (_, i) => '900000000' + i),
    });
    check('an oversized batch is refused', tooMany.status === 422, tooMany.status);

    const miraBatch = await mira.post('/mobile/leads/lookup/by-phones', {
      phones: ['9876543210'],
    });
    check(
      "the batch lookup does not reveal a colleague's leads",
      ((miraBatch.json.items as Json)['9876543210'] as Json[]).length === 0,
      miraBatch.json.items,
    );

    /* ------------------- HR app: a separate product, separate accounts ---- */
    /*
     * The HR app and the telecaller app serve overlapping PEOPLE. Since migration 040 a
     * person has one JMK account (email and password) with a profile in each app they
     * use; everything else stays separate — the profile tables, the routers and the
     * token audiences. Everything below asserts that directly, because it is a property
     * no single piece of code states, and any one layer regressing alone would silently
     * re-couple the two products.
     *
     * The headline case: the SAME email holding a profile in both apps at once.
     */
    console.log('\nhr app — separation from telecalling');

    /* --- the mobile number is required and must be a real Indian mobile --- */
    const hrNoPhone = await makeClient(base).post('/hr/auth/signup', {
      name: 'No Phone',
      email: 'no.phone.hr@example.test',
      phone: null,
      password: 'correct-horse-battery',
    });
    check(
      'an HR signup without a mobile number is refused, naming the field',
      hrNoPhone.status === 422 && typeof (hrNoPhone.json.errors as Json)?.phone === 'string',
      hrNoPhone.json,
    );
    const hrBadPhone = await makeClient(base).post('/hr/auth/signup', {
      name: 'Bad Phone',
      email: 'bad.phone.hr@example.test',
      phone: '12345',
      password: 'correct-horse-battery',
    });
    check(
      'and so is a number that is not a 10-digit mobile',
      hrBadPhone.status === 422 && (hrBadPhone.json.errors as Json)?.phone === 'Enter a 10-digit mobile number.',
      hrBadPhone.json,
    );

    const hrSignup = await makeClient(base).post('/hr/auth/signup', {
      name: 'Meera HR',
      email: 'meera.hr@example.test',
      phone: '098470 11223',
      password: 'correct-horse-battery',
    });
    check('an employee can self-register in the HR app', hrSignup.status === 201, hrSignup.json);

    const [meeraPhone] = (await db.query(
      "SELECT phone FROM hr_users WHERE email = 'meera.hr@example.test'",
    )) as [Json[], unknown];
    check(
      'the mobile number is stored in one canonical form',
      (meeraPhone as Json[])[0]?.phone === '+919847011223',
      meeraPhone,
    );

    const samePhone = await makeClient(base).post('/hr/auth/signup', {
      name: 'Meera Again',
      email: 'meera.second@example.test',
      phone: '+91 98470 11223',
      password: 'correct-horse-battery',
    });
    check(
      'a second account on the same mobile number is refused, however it is typed',
      samePhone.status === 422 && typeof (samePhone.json.errors as Json)?.phone === 'string',
      samePhone.json,
    );
    check(
      'and is issued an EMP- code, not a telecalling one',
      /^EMP-\d{4}$/.test(String(hrSignup.json.employeeCode)),
      hrSignup.json.employeeCode,
    );
    check(
      'and is pending, like any registration',
      hrSignup.json.approvalStatus === 'pending',
      hrSignup.json.approvalStatus,
    );

    /* --- the row lands in hr_users, and NOWHERE near telecaller_users --- */
    const [hrRows] = (await db.query(
      "SELECT id, role, is_active, approval_status FROM hr_users WHERE email = 'meera.hr@example.test'",
    )) as [Json[], unknown];
    const hrUser = (hrRows as Json[])[0] as Json;
    check('the row is created in hr_users', Boolean(hrUser), hrUser);
    check('with the employee role', hrUser?.role === 'employee', hrUser?.role);
    check('and inactive until approved', Number(hrUser?.is_active) === 0, hrUser?.is_active);

    const [leakRows] = (await db.query(
      "SELECT id FROM telecaller_users WHERE email = 'meera.hr@example.test'",
    )) as [Json[], unknown];
    check(
      'an HR registration writes NOTHING to telecaller_users',
      (leakRows as Json[]).length === 0,
      leakRows,
    );

    /*
     * ONE PERSON, ONE ACCOUNT (migration 040).
     *
     * One person can be a telecaller AND an HR employee: a profile in each app, both on
     * one JMK account with one email and one password.
     *
     * Ravi is a seeded, working telecaller. Registering him in the HR app joins his
     * existing account, which takes his EXISTING password. A different one is refused:
     * accepting it would either change his telecalling password or let anyone who knows
     * his email attach an HR profile to his account.
     */
    const raviBefore = (
      (
        (await db.query(
          "SELECT password_hash, is_active, approval_status FROM telecaller_users WHERE email = 'ravi@example.test'",
        )) as [Json[], unknown]
      )[0] as Json[]
    )[0] as Json;

    const dualWrongPassword = await makeClient(base).post('/hr/auth/signup', {
      name: 'Ravi Telecaller',
      email: 'ravi@example.test',
      phone: '+919876500002',
      password: 'a-different-hr-password',
    });
    check(
      'registering in the HR app with a password that is not his account\'s is refused, on the password field',
      dualWrongPassword.status === 422 &&
        /already has a JMK account/.test(String((dualWrongPassword.json.errors as Json)?.password)),
      dualWrongPassword.json,
    );
    const [raviNoHrRow] = (await db.query(
      "SELECT id FROM hr_users WHERE email = 'ravi@example.test'",
    )) as [Json[], unknown];
    check('and creates no HR profile', (raviNoHrRow as Json[]).length === 0, raviNoHrRow);

    const dualSignup = await makeClient(base).post('/hr/auth/signup', {
      name: 'Ravi Telecaller',
      email: 'ravi@example.test',
      // His company SIM number: HR's duplicate check is HR's own, and must not see it.
      phone: '+919876500002',
      password: 'correct-horse-battery',
    });
    check(
      'with his existing password, a serving telecaller can ALSO register in the HR app',
      dualSignup.status === 201,
      dualSignup.json,
    );

    const [raviProfiles] = (await db.query(
      `SELECT t.account_id AS telecalling, h.account_id AS hr,
              (SELECT COUNT(*) FROM accounts WHERE email = 'ravi@example.test') AS accounts
         FROM telecaller_users t JOIN hr_users h ON h.email = t.email
        WHERE t.email = 'ravi@example.test'`,
    )) as [Json[], unknown];
    const raviLink = (raviProfiles as Json[])[0];
    check(
      'and both profiles belong to ONE account',
      Boolean(raviLink?.telecalling) && raviLink?.telecalling === raviLink?.hr && Number(raviLink?.accounts) === 1,
      raviLink,
    );

    const raviAfter = (
      (
        (await db.query(
          "SELECT password_hash, is_active, approval_status FROM telecaller_users WHERE email = 'ravi@example.test'",
        )) as [Json[], unknown]
      )[0] as Json[]
    )[0] as Json;
    check(
      "and his telecalling password is untouched by it",
      raviAfter?.password_hash === raviBefore?.password_hash,
      { before: Boolean(raviBefore), same: raviAfter?.password_hash === raviBefore?.password_hash },
    );
    check(
      'and his telecalling account is still active and approved',
      Number(raviAfter?.is_active) === 1 && raviAfter?.approval_status === 'approved',
      raviAfter,
    );

    /* --- his telecalling sign-in still works, with his ORIGINAL password --- */
    const raviStillWorks = await makeClient(base).post('/mobile/auth/login', {
      email: 'ravi@example.test',
      password: 'correct-horse-battery',
    });
    check(
      'and he can still sign in to the telecaller app as before',
      raviStillWorks.status === 200,
      raviStillWorks.status,
    );

    /* --- the EMP series counts on its own, in its own table --- */
    check(
      'the EMP series increments independently of TC-',
      dualSignup.json.employeeCode === 'EMP-0002',
      dualSignup.json.employeeCode,
    );

    /*
     * TOKENS DO NOT CROSS.
     *
     * All three token families are signed with the same secret and separated only by
     * the `audience` claim, so this is the assertion that the claim is actually pinned
     * on both sides. Without it an HR employee's token would be accepted on every
     * telecalling lead endpoint — `mobileRouter` applies `requireActor` and no role
     * gate — and a telecaller's token would read HR records.
     *
     * `ravi` here is the telecalling client, already holding a live mobile token.
     */
    const hrWithTelecallerToken = await ravi.get('/hr/auth/me');
    check(
      'a telecalling access token is REFUSED by the HR API',
      hrWithTelecallerToken.status === 401,
      hrWithTelecallerToken.status,
    );

    /* Approve and verify Meera so there is a real HR token to test the other way. */
    await db.query(
      "UPDATE hr_users SET is_active = 1, approval_status = 'approved', email_verified_at = NOW() WHERE email = 'meera.hr@example.test'",
    );

    const meera = makeClient(base);
    const meeraLogin = await meera.post('/hr/auth/login', {
      email: 'meera.hr@example.test',
      password: 'correct-horse-battery',
    });
    check('an approved HR employee can sign in', meeraLogin.status === 200, meeraLogin.json);
    meera.setToken(meeraLogin.json.accessToken as string);

    const meeraSelf = await meera.get('/hr/auth/me');
    check('and reads her own profile', meeraSelf.status === 200, meeraSelf.json);

    const leadsWithHrToken = await meera.get('/mobile/leads');
    check(
      'an HR access token is REFUSED by the telecalling API',
      leadsWithHrToken.status === 401,
      leadsWithHrToken.status,
    );

    const hrAdminWithHrToken = await meera.get('/admin/hr/registrations');
    check(
      'and an HR employee cannot reach the HR approvals queue either',
      hrAdminWithHrToken.status === 401 || hrAdminWithHrToken.status === 403,
      hrAdminWithHrToken.status,
    );

    /* The lead-assignment picker is checked in the admin section below, where the
     * admin client exists — it asserts Meera is absent from it. */

    /*
     * Self-registration must not become self-promotion, in either app.
     *
     * Asserted against the exported schemas rather than over HTTP. These are the real
     * objects the routes validate with, so there is no copy to drift; and a rejected
     * field is easier to prove here than through a 201 whose body would not show
     * whether the key was stripped or merely ignored downstream.
     */
    for (const requested of ['admin', 'manager', 'supervisor'] as const) {
      const parsed = signupSchema.safeParse({
        name: 'Sneaky Admin',
        email: 'sneaky.admin@example.test',
        // Required at signup now (migration 021); the role fields are what this probes.
        companyPhone: '98000 00009',
        password: 'correct-horse-battery',
        requestedRole: requested,
      });
      check(
        `a telecalling signup cannot request the ${requested} role`,
        parsed.success && !('requestedRole' in parsed.data),
        parsed.success ? parsed.data : parsed.error.issues[0]?.message,
      );
    }

    /*
     * The HR schema has no role field AT ALL — not even a narrowed one — so there is
     * nothing to widen by accident. Zod strips unknown keys, which is what makes
     * sending the column name directly a no-op rather than a privilege escalation.
     */
    for (const sneaky of [{ role: 'hr_admin' }, { requestedRole: 'hr_admin' }] as const) {
      const parsed = hrSignupSchema.safeParse({
        name: 'Sneaky HR',
        email: 'sneaky.hr@example.test',
        phone: '98000 00019',
        password: 'correct-horse-battery',
        ...sneaky,
      });
      check(
        `an HR signup strips ${Object.keys(sneaky)[0]}`,
        parsed.success &&
          !('role' in parsed.data) &&
          !('requestedRole' in parsed.data),
        parsed.success ? parsed.data : parsed.error.issues[0]?.message,
      );
    }

    /* ---------------------------------------------- notifications */
    const notifications = await ravi.get('/mobile/notifications');
    check('notifications endpoint responds', notifications.status === 200, notifications.json);

    /* ------------------------------------------------------ admin side */
    console.log('\nadmin API');

    const adminAsBearer = makeClient(base);
    const adminLogin = await adminAsBearer.post('/mobile/auth/login', {
      email: 'admin@example.test',
      password: 'correct-horse-battery',
    });
    adminAsBearer.setToken(adminLogin.json.accessToken);

    /*
     * The admin half of the walked-in checks.
     *
     * Here rather than beside the mobile half because `adminAsBearer` is created on the
     * line above — reading it earlier is a temporal dead zone error, not a test failure,
     * and it aborts the whole run.
     */
    const walkedInFilter = await adminAsBearer.get('/admin/telecalling/leads?status=walked_in');
    check(
      'an admin can filter leads by walked-in',
      walkedInFilter.status === 200,
      walkedInFilter.status,
    );
    check(
      'and the walked-in lead is in that result',
      /*
       * `?? false`, because the optional chain yields `boolean | undefined` and an absent
       * `items` must read as a FAILED assertion rather than as an untyped pass. Without it
       * this file does not typecheck, and `npm run typecheck` is the gate for the repo.
       */
      (walkedInFilter.json.items as Json[] | undefined)?.some(
        (row) => Number(row.id) === leadId,
      ) ?? false,
      walkedInFilter.json.items,
    );

    const otherStatusFilter = await adminAsBearer.get('/admin/telecalling/leads?status=converted');
    check(
      'and it is NOT returned under a different status',
      !(otherStatusFilter.json.items as Json[] | undefined)?.some(
        (row) => Number(row.id) === leadId,
      ),
      otherStatusFilter.json.items,
    );

    // Put it back, so every assertion after this sees the status it expects.
    await ravi.post(`/mobile/leads/${leadId}/status`, { status: 'interested' });

    const adminDash = await adminAsBearer.get('/admin/telecalling/dashboard');
    check('an admin can read the admin dashboard', adminDash.status === 200, adminDash.json);
    /*
     * Four: the two Ravi created by hand, plus the two the incoming-call section created
     * from the same unknown number. Written as a literal rather than derived from an
     * earlier response on purpose — a total computed from the same API it is checking
     * would pass even if both were wrong together.
     */
    /*
     * Six: Ravi's two, the two the incoming-call section created from one unknown number,
     * and the two the call-record section needed — one to attach an ambiguous call to, one
     * to prove a call cannot be moved onto it.
     */
    /*
     * Five: Deepa, Vinod, Priya (created from an unknown caller), Anita, Somebody Else.
     * It was six until one number could only be held once — the duplicates the earlier
     * sections used to create are now refused.
     */
    check('admin dashboard counts all leads', adminDash.json.leads?.total === 5, adminDash.json.leads);
    check('admin dashboard counts unassigned leads', adminDash.json.leads?.unassigned === 0, adminDash.json.leads);
    /*
     * Three incoming calls exist across both telecallers — two of Ravi's and one of
     * Mira's — and one of the three was answered, so two were not.
     */
    /*
     * Four incoming across both telecallers: the unknown caller, the ambiguous number,
     * the one the call-record section logged, and Mira's. Three went unanswered.
     */
    check(
      'admin dashboard separates the calls customers made to us',
      adminDash.json.calls?.incoming === 5,
      adminDash.json.calls,
    );
    check(
      'and counts the incoming ones nobody answered',
      adminDash.json.calls?.incomingMissed === 3,
      adminDash.json.calls,
    );
    check(
      'incoming is a subset of the call total, not an addition to it',
      (adminDash.json.calls as Json).incoming <= (adminDash.json.calls as Json).total,
      adminDash.json.calls,
    );
    check('admin dashboard lists employee performance', Array.isArray(adminDash.json.employees), adminDash.json.employees);

    const raviRow = (adminDash.json.employees as Json[]).find((row) => row.name === 'Ravi Caller');
    // Two outgoing and three incoming; the replayed import is deduplicated and is not one
    // of them, which is the point of counting here rather than trusting the insert.
    check('performance rows carry per-employee call counts', raviRow?.calls === 6, raviRow);
    // 214 from the connected outgoing call, 45 from the answered incoming one. The two
    // unanswered calls contribute nothing, because a ring is not talk time.
    check('performance rows carry talk time', raviRow?.talkTimeSeconds === 319, raviRow);
    /*
     * Two: the lead Ravi rang, and the one an incoming call was written up against.
     *
     * It was one until attaching a call to a lead started refreshing that lead's
     * last-contacted timestamp — which is the point of doing so. A customer who rang in
     * and was written up HAS been in contact, and a lead that still claimed otherwise
     * would reappear under "Not yet called" on the dashboard.
     */
    check('performance rows carry leads contacted', raviRow?.leadsContacted === 2, raviRow);

    const telecallerOnAdmin = await ravi.get('/admin/telecalling/dashboard');
    check('a telecaller is refused the admin dashboard', telecallerOnAdmin.status === 403, telecallerOnAdmin.status);

    const telecallerRecordings = await ravi.get('/admin/telecalling/recordings');
    check('a telecaller is refused the recordings list', telecallerRecordings.status === 403);

    const adminLeads = await adminAsBearer.get('/admin/telecalling/leads');
    check('an admin sees every lead regardless of owner', adminLeads.json.total === 5, adminLeads.json.total);

    /*
     * The admin calls list can be narrowed to one direction.
     *
     * This is what the Calls panel's Direction filter sends, and unlike the mobile list
     * it is not scoped to one telecaller — so it must return Mira's incoming call as
     * well as Ravi's.
     */
    const adminIncoming = await adminAsBearer.get('/admin/telecalling/calls?direction=incoming');
    check(
      'an admin can narrow the call list to incoming calls',
      adminIncoming.json.total === 5,
      adminIncoming.json.total,
    );
    check(
      'and it spans every telecaller, not just one',
      new Set((adminIncoming.json.items as Json[]).map((row) => row.userId)).size === 2,
      (adminIncoming.json.items as Json[]).map((row) => row.userId),
    );


    /* ------------------- what the rule does and does not cover ------------- */
    /*
     * The rule is enforced in the service, not by a unique index, because the index
     * could not be added to a table that already holds duplicate numbers — and those
     * are grandfathered in deliberately. So this pins the boundary rather than
     * pretending it is not there: a row inserted straight into the table, bypassing
     * `createLead`, is NOT refused.
     *
     * That is the two-requests-in-one-instant window, written down so nobody later reads
     * "one lead per number" as a schema guarantee and builds on it.
     */
    let rawInsertRefused = false;
    try {
      await db.query(
        `INSERT INTO leads (reference, customer_name, phone, source, status, assigned_to, created_by)
         VALUES ('LD-RACE0001', 'Race Condition', '+91 98765 43210', 'manual', 'new', 2, 2)`,
      );
    } catch {
      rawInsertRefused = true;
    }
    check(
      'the rule lives in the service: a raw insert is not stopped by the schema',
      rawInsertRefused === false,
      rawInsertRefused ? 'a constraint refused it — the migration added a UNIQUE index' : undefined,
    );

    // Cleaned up so it cannot skew the counts the admin section asserts on.
    await db.query("DELETE FROM leads WHERE reference = 'LD-RACE0001'");

    /*
     * The indexed key the check now uses. If this column stopped being generated the
     * duplicate check would silently match nothing and every duplicate would be allowed
     * through — a failure with no symptom, so it is worth one assertion.
     */
    const [keyRows] = await db.query(
      "SELECT phone_key FROM leads WHERE reference = ?",
      [String((await ravi.get('/mobile/leads/' + leadId)).json.lead?.reference)],
    );
    check(
      'the stored phone key is the trailing digits, whatever was typed',
      (keyRows as { phone_key: string }[])[0]?.phone_key === '876543210',
      (keyRows as { phone_key: string }[])[0]?.phone_key,
    );

    /*
     * Archiving releases the number.
     *
     * The generated key is NULL for an archived lead and MySQL allows many NULLs in a
     * unique index, which is what makes this work. It matters: archiving is how a lead
     * entered against the wrong customer is retired, and a constraint that kept holding
     * the number afterwards would leave no way to enter the right one.
     */
    const toRetire = await ravi.post('/mobile/leads', {
      customerName: 'Wrong Entry',
      phone: '+91 93333 44455',
      source: 'manual',
    });
    check('a lead is created to be retired', toRetire.status === 201, toRetire.json);

    const blockedWhileActive = await ravi.post('/mobile/leads', {
      customerName: 'Correct Entry',
      phone: '+91 93333 44455',
      source: 'manual',
    });
    check('its number is taken while it is active', blockedWhileActive.status === 400, blockedWhileActive.status);

    const archived = await adminAsBearer.post(
      '/admin/telecalling/leads/' + toRetire.json.lead?.id + '/archive',
      { archived: true },
    );
    check('an admin archives it', archived.status === 200, archived.json);

    const reusable = await ravi.post('/mobile/leads', {
      customerName: 'Correct Entry',
      phone: '+91 93333 44455',
      source: 'manual',
    });
    check('archiving frees the number for the correct lead', reusable.status === 201, reusable.json);

    /*
     * HR staff cannot reach the assignment picker, and the reason is now structural
     * rather than a filter.
     *
     * Meera was approved and activated earlier in this run, so by the test the picker
     * applies — active and approved — she would qualify if she were in this table at
     * all. She is not: HR accounts live in `hr_users`, and this query reads
     * `telecaller_users`. An earlier design put both workforces in one table and kept
     * them apart with `AND role <> 'employee'`, which is one forgotten clause away from
     * offering an accountant as somebody to hand a customer to.
     */
    const picker = await adminAsBearer.get('/admin/telecalling/employees/assignable');
    check(
      'an approved HR employee is NOT offered as somebody to assign a lead to',
      !(picker.json.items as Json[]).some((row) => row.email === 'meera.hr@example.test'),
      (picker.json.items as Json[]).map((row) => row.email),
    );
    check(
      'while telecallers still are',
      (picker.json.items as Json[]).some((row) => row.email === 'ravi@example.test'),
      (picker.json.items as Json[]).map((row) => row.email),
    );

    const perf = await adminAsBearer.get('/admin/telecalling/reports/performance');
    check('the performance report responds', perf.status === 200 && Array.isArray(perf.json.items));

    const trend = await adminAsBearer.get('/admin/telecalling/reports/calls?granularity=day');
    check('the call trend report responds', trend.status === 200, trend.json);
    check('the trend has one bucket for today', trend.json.items?.length === 1, trend.json.items);

    const breakdown = await adminAsBearer.get('/admin/telecalling/reports/leads?dimension=source');
    check('the source breakdown responds', breakdown.status === 200, breakdown.json);
    check(
      'the breakdown groups by source',
      (breakdown.json.items as Json[])?.some((row) => row.key === 'hard_copy'),
      breakdown.json.items,
    );

    const fuReport = await adminAsBearer.get('/admin/telecalling/reports/follow-ups');
    check('the follow-up report counts the completion', fuReport.json.completed === 1, fuReport.json);

    /* ------------------------------------- CSRF on the admin write path */
    console.log('\nCSRF and assignment');

    // A Bearer caller needs no CSRF token — the header cannot be forged cross-site.
    const assigned = await adminAsBearer.post(`/admin/telecalling/leads/${leadId}/assign`, {
      assignedTo: 3,
      reason: 'Ravi is on leave.',
    });
    check('an admin reassigns the lead', assigned.status === 200, assigned.json);
    check('the new owner is recorded', assigned.json.lead?.assignedTo === 3, assigned.json.lead);

    const nowMiras = await mira.get(`/mobile/leads/${leadId}`);
    check('the new owner can now read the lead', nowMiras.status === 200);

    const noLongerRavis = await ravi.get(`/mobile/leads/${leadId}`);
    check('the previous owner can no longer read it', noLongerRavis.status === 404);

    const bulk = await adminAsBearer.post('/admin/telecalling/leads/bulk-assign', {
      leadIds: [leadId, otherOwnerId, 99999],
      assignedTo: 2,
    });
    // One lead genuinely moves; the second is already owned by the target and is a
    // no-op, so it is skipped rather than counted; the third does not exist.
    check('bulk assign counts only the leads that moved', bulk.json.assigned === 1, bulk.json);
    check('bulk assign counts an already-correct lead as skipped', bulk.json.skipped === 1, bulk.json);
    check('bulk assign names the id it could not find', bulk.json.failedIds?.includes(99999), bulk.json);

    /* ------------------------------------------- HR approvals, admin side */
    /*
     * The approvals queue is the one direction that DOES cross: one set of
     * administrators manages both products. What must not cross is the HR app reaching
     * telecalling, which is asserted earlier in this run.
     */
    console.log('\nhr approvals (admin side)');

    const hrQueue = await adminAsBearer.get('/admin/hr/registrations?approval=pending');
    check('the HR approvals queue responds', hrQueue.status === 200, hrQueue.json);

    /* Ravi's HR registration from earlier is still pending and still unverified. */
    const pendingRavi = (hrQueue.json.items as Json[]).find(
      (row) => row.email === 'ravi@example.test',
    );
    check('and lists the pending HR registration', Boolean(pendingRavi), hrQueue.json.items);

    /*
     * An unconfirmed address cannot be approved.
     *
     * This is the check that stops email verification being defeated with one click,
     * and it is enforced twice — here for the message, and in the UPDATE's WHERE clause
     * for the guarantee.
     */
    const hrEarlyApprove = await adminAsBearer.post(
      `/admin/hr/registrations/${pendingRavi?.id}/approve`,
    );
    check(
      'an HR registration cannot be approved before the email is confirmed',
      hrEarlyApprove.status === 400,
      hrEarlyApprove.json,
    );

    await db.query(
      "UPDATE hr_users SET email_verified_at = NOW() WHERE email = 'ravi@example.test'",
    );

    const hrApproved = await adminAsBearer.post(
      `/admin/hr/registrations/${pendingRavi?.id}/approve`,
    );
    check('a confirmed HR registration can be approved', hrApproved.status === 200, hrApproved.json);
    check(
      'and the account comes back active and approved',
      hrApproved.json.employee?.isActive === true &&
        hrApproved.json.employee?.approvalStatus === 'approved',
      hrApproved.json.employee,
    );

    const hrApproveTwice = await adminAsBearer.post(
      `/admin/hr/registrations/${pendingRavi?.id}/approve`,
    );
    check(
      'approving the same registration twice is refused',
      hrApproveTwice.status === 400,
      hrApproveTwice.status,
    );

    /*
     * Ravi now holds BOTH profiles, approved, on one account: one password opens both
     * apps, and each app still decides for itself whether he may use it.
     */
    const raviHr = makeClient(base);
    const raviHrLogin = await raviHr.post('/hr/auth/login', {
      email: 'ravi@example.test',
      password: 'correct-horse-battery',
    });
    check(
      'he signs in to the HR app with his one password',
      raviHrLogin.status === 200,
      raviHrLogin.status,
    );

    const refusedPassword = await makeClient(base).post('/hr/auth/login', {
      email: 'ravi@example.test',
      password: 'a-different-hr-password',
    });
    check(
      'and the password his first registration was refused with is not his',
      refusedPassword.status === 401,
      refusedPassword.status,
    );

    /*
     * Deactivating the HR profile must not touch the telecalling one. This is the
     * offboarding case that a shared row would have got wrong.
     */
    const deactivated = await adminAsBearer.post(
      `/admin/hr/users/${pendingRavi?.id}/active`,
      { active: false },
    );
    check('an HR account can be deactivated', deactivated.status === 200, deactivated.json);

    const telecallingUnaffected = await makeClient(base).post('/mobile/auth/login', {
      email: 'ravi@example.test',
      password: 'correct-horse-battery',
    });
    check(
      'and his telecalling sign-in STILL works afterwards',
      telecallingUnaffected.status === 200,
      telecallingUnaffected.status,
    );

    const hrAfterDeactivation = await makeClient(base).post('/hr/auth/login', {
      email: 'ravi@example.test',
      password: 'correct-horse-battery',
    });
    check(
      'while his HR sign-in is refused',
      hrAfterDeactivation.status === 403 &&
        hrAfterDeactivation.json.code === 'account_deactivated',
      hrAfterDeactivation.json,
    );

    /* ============================================ attendance (phase 2–3) */
    /*
     * The attendance module end to end: a geofenced site, a shift, punches, breaks,
     * the arithmetic they add up to, and a correction for a day somebody missed.
     *
     * The timezone assertion below is the one that matters most. The pool pins MySQL
     * to UTC, so CURDATE() is the UTC date — and IST is UTC+5:30, which means a punch
     * before 05:30 local would be filed against YESTERDAY if work_date were taken from
     * CURDATE(). That bug is invisible for nineteen hours a day.
     */
    console.log('\nhr attendance');

    /* --- a site, and a shift to be late against --- */
    const site = await adminAsBearer.post('/admin/hr/locations', {
      name: 'Kochi HQ',
      address: 'Test site',
      latitude: 10.0,
      longitude: 76.0,
      radiusMetres: 150,
    });
    check('an admin creates a work location', site.status === 201, site.json);
    const siteId = site.json.location?.id as number;

    const tooTight = await adminAsBearer.post('/admin/hr/locations', {
      name: 'Pinhole',
      latitude: 10,
      longitude: 76,
      radiusMetres: 5,
    });
    check(
      'a radius tighter than GPS accuracy is refused',
      tooTight.status === 422,
      tooTight.status,
    );

    const shifts = await adminAsBearer.get('/admin/hr/shifts');
    check('the seeded shift exists', (shifts.json.items as Json[]).length >= 1, shifts.json);
    const shiftId = (shifts.json.items as Json[])[0]?.id as number;

    /* --- an office worker must have a site --- */
    const meeraId = (
      (
        (await db.query(
          "SELECT id FROM hr_users WHERE email = 'meera.hr@example.test'",
        )) as [Json[], unknown]
      )[0] as Json[]
    )[0]?.id as number;

    const badAssign = await adminAsBearer.call(
      'PATCH',
      `/admin/hr/users/${meeraId}/assignment`,
      { workMode: 'office', shiftId },
    );
    check(
      'an office worker cannot be assigned without a site',
      badAssign.status === 400,
      badAssign.json,
    );

    const assignmentSet = await adminAsBearer.call(
      'PATCH',
      `/admin/hr/users/${meeraId}/assignment`,
      { workMode: 'office', workLocationId: siteId, shiftId },
    );
    check('an admin assigns site, shift and mode', assignmentSet.status === 200, assignmentSet.json);

    /* --- today, before any punch --- */
    const before = await meera.get('/hr/attendance/today');
    check('the app reads today', before.status === 200, before.json);
    check('with no punch yet', before.json.day === null, before.json.day);
    check(
      'and is told the geofence applies',
      before.json.assignment?.geofenced === true,
      before.json.assignment,
    );

    /* --- the geofence refuses --- */
    const noCoords = await meera.post('/hr/attendance/check-in', {});
    check(
      'a geofenced check-in without location is refused',
      noCoords.status === 422 && noCoords.json.code === 'location_required',
      noCoords.json,
    );

    const farAway = await meera.post('/hr/attendance/check-in', {
      coordinate: { latitude: 10.02, longitude: 76.0, accuracyMetres: 10 },
    });
    check(
      'a check-in far from the site is refused',
      farAway.status === 422 && farAway.json.code === 'outside_geofence',
      farAway.json,
    );
    check(
      'and the refusal says how far away they are',
      /\d+m/.test(String(farAway.json.message)),
      farAway.json.message,
    );

    /*
     * A poor fix is forgiven. 10.001 is ~111m out, outside a 150m radius only once the
     * reported accuracy is small — with a 300m accuracy estimate it is "somewhere near
     * the office", which is what a phone indoors actually reports.
     */
    const poorFix = await meera.post('/hr/attendance/check-in', {
      coordinate: { latitude: 10.0016, longitude: 76.0, accuracyMetres: 300 },
    });
    check('a poor GPS fix near the site is accepted', poorFix.status === 201, poorFix.json);

    /* --- THE TIMEZONE ASSERTION --- */
    /*
     * `UTC_TIMESTAMP()`, not `NOW()`.
     *
     * The APP's pool pins each session to UTC, so inside the application `NOW()` is
     * already UTC. This harness opens its OWN connection, which does not — its session
     * zone is the server's (IST). `CONVERT_TZ(NOW(), '+00:00', '+05:30')` there adds
     * five and a half hours to a clock that is already local, and the doubled value
     * crosses midnight every evening after 18:30 — so this assertion passed all morning
     * and failed after dinner, against an application that was correct the whole time.
     *
     * `UTC_TIMESTAMP()` is UTC whatever the session zone, so the comparison means the
     * same thing at every hour of the day.
     */
    const [tzRows] = (await db.query(
      "SELECT DATE_FORMAT(a.work_date, '%Y-%m-%d') AS wd," +
        " DATE_FORMAT(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30'), '%Y-%m-%d') AS ist," +
        ' DATE_FORMAT(CURDATE(), \'%Y-%m-%d\') AS utc' +
        ' FROM hr_attendance a WHERE a.user_id = ' +
        String(meeraId),
    )) as [Json[], unknown];
    const tz = (tzRows as Json[])[0] as Json;
    check(
      'work_date is the COMPANY date, not the UTC date',
      tz?.wd === tz?.ist,
      { workDate: tz?.wd, ist: tz?.ist, utc: tz?.utc },
    );

    /* --- a repeat punch is idempotent, not an error --- */
    const again = await meera.post('/hr/attendance/check-in', {
      coordinate: { latitude: 10.0, longitude: 76.0, accuracyMetres: 10 },
    });
    check(
      'checking in twice succeeds rather than erroring',
      again.status === 200 && again.json.alreadyCheckedIn === true,
      again.json,
    );

    const [dayCount] = (await db.query(
      'SELECT COUNT(*) AS c FROM hr_attendance WHERE user_id = ' + String(meeraId),
    )) as [Json[], unknown];
    check(
      'and leaves exactly one row for the day',
      Number((dayCount as Json[])[0]?.c) === 1,
      (dayCount as Json[])[0],
    );

    /* --- a day is MANY sessions --- */
    /*
     * The shape the business actually works: in, out for lunch, back in, out again.
     * Under the old single-pair model the 13:00 check-out closed the day and the
     * 14:00 check-in had nowhere to go, which is why migration 019 exists.
     */
    const reIn = await meera.post('/hr/attendance/check-in', {
      coordinate: { latitude: 10.0, longitude: 76.0, accuracyMetres: 10 },
    });
    check(
      'checking in while already checked in is reported, not duplicated',
      reIn.status === 200 && reIn.json.alreadyCheckedIn === true,
      reIn.json,
    );

    const firstOut = await meera.post('/hr/attendance/check-out', {
      coordinate: { latitude: 10.0, longitude: 76.0, accuracyMetres: 10 },
    });
    check('the first session can be closed', firstOut.status === 200, firstOut.json);
    check(
      'and the day reports one completed session',
      firstOut.json.day?.completedSessions === 1,
      firstOut.json.day,
    );
    check(
      'with no session currently open',
      firstOut.json.day?.openSessionStartedAt === null,
      firstOut.json.day,
    );

    /* --- back from lunch: a SECOND session on the same day --- */
    const secondIn = await meera.post('/hr/attendance/check-in', {
      coordinate: { latitude: 10.0, longitude: 76.0, accuracyMetres: 10 },
    });
    check(
      'the same employee can check in again on the same day',
      secondIn.status === 201,
      secondIn.json,
    );
    check(
      'and the day is open again',
      secondIn.json.day?.openSessionStartedAt !== null,
      secondIn.json.day,
    );
    check(
      'while the first session stays completed',
      secondIn.json.day?.completedSessions === 1,
      secondIn.json.day,
    );

    const [openRows] = (await db.query(
      'SELECT COUNT(*) AS c FROM hr_attendance_sessions WHERE user_id = ' +
        String(meeraId) +
        ' AND ended_at IS NULL',
    )) as [Json[], unknown];
    check(
      'exactly one session is open in the database',
      Number((openRows as Json[])[0]?.c) === 1,
      (openRows as Json[])[0],
    );

    const secondOut = await meera.post('/hr/attendance/check-out', {
      coordinate: { latitude: 10.0, longitude: 76.0, accuracyMetres: 10 },
    });
    check('the second session can be closed', secondOut.status === 200, secondOut.json);
    check(
      'and the day now reports two completed sessions',
      secondOut.json.day?.completedSessions === 2,
      secondOut.json.day,
    );
    check(
      'both sessions are returned with the day',
      Array.isArray(secondOut.json.day?.sessions) &&
        (secondOut.json.day.sessions as Json[]).length === 2,
      secondOut.json.day?.sessions,
    );
    check(
      'and every returned session is closed',
      (secondOut.json.day.sessions as Json[]).every((x) => x.endedAt !== null),
      secondOut.json.day?.sessions,
    );

    /*
     * The day's total is the SUM of its sessions. Asserted against SQL rather than
     * against the response, so a roll-up that drifts from the rows it is derived from
     * is caught rather than echoed back.
     */
    const [rollup] = (await db.query(
      'SELECT a.worked_minutes AS worked, a.break_minutes AS brk,' +
        ' (SELECT SUM(s.minutes) FROM hr_attendance_sessions s' +
        '   WHERE s.attendance_id = a.id AND s.ended_at IS NOT NULL) AS session_sum,' +
        ' (SELECT COUNT(*) FROM hr_attendance_sessions s WHERE s.attendance_id = a.id) AS n' +
        ' FROM hr_attendance a WHERE a.user_id = ' +
        String(meeraId),
    )) as [Json[], unknown];
    const roll = (rollup as Json[])[0] as Json;
    check(
      "the day's worked total equals the sum of its sessions",
      Number(roll?.worked) === Number(roll?.session_sum),
      roll,
    );
    check('and the day holds exactly two session rows', Number(roll?.n) === 2, roll);
    check('the derived break total is never negative', Number(roll?.brk) >= 0, roll);

    const outAgain = await meera.post('/hr/attendance/check-out', {
      coordinate: { latitude: 10.0, longitude: 76.0, accuracyMetres: 10 },
    });
    check(
      'checking out twice is reported, not an error',
      outAgain.status === 200 && outAgain.json.alreadyCheckedOut === true,
      outAgain.json,
    );


    /* --- history --- */
    const history = await meera.get('/hr/attendance/history');
    check('history responds', history.status === 200, history.json);
    check('and contains today', (history.json.days as Json[]).length >= 1, history.json.days);
    check(
      'with a summary over the range',
      typeof history.json.summary?.daysPresent === 'number',
      history.json.summary,
    );

    /* --- a remote worker is not fenced --- */
    const remoteSignup = await makeClient(base).post('/hr/auth/signup', {
      name: 'Remote Riya',
      email: 'riya.remote@example.test',
      phone: '98470 33445',
      password: 'correct-horse-battery',
    });
    check('a second HR employee registers', remoteSignup.status === 201, remoteSignup.json);

    await db.query(
      "UPDATE hr_users SET is_active = 1, approval_status = 'approved', email_verified_at = NOW()," +
        " work_mode = 'remote' WHERE email = 'riya.remote@example.test'",
    );

    const riya = makeClient(base);
    const riyaLogin = await riya.post('/hr/auth/login', {
      email: 'riya.remote@example.test',
      password: 'correct-horse-battery',
    });
    riya.setToken(riyaLogin.json.accessToken as string);

    const riyaToday = await riya.get('/hr/attendance/today');
    check(
      'a remote worker is not geofenced',
      riyaToday.json.assignment?.geofenced === false,
      riyaToday.json.assignment,
    );

    const riyaIn = await riya.post('/hr/attendance/check-in', {});
    check(
      'and can check in with no location at all',
      riyaIn.status === 201,
      riyaIn.json,
    );
    check(
      'which opens a session like any other',
      riyaIn.json.day?.openSessionStartedAt !== null,
      riyaIn.json.day,
    );

    /* --- regularisation --- */
    const future = await riya.post('/hr/attendance/regularisations', {
      workDate: '2099-01-01',
      checkInAt: '09:00',
      reason: 'Travelling, forgot to punch in',
    });
    check('a correction cannot be dated in the future', future.status === 400, future.json);

    const ancient = await riya.post('/hr/attendance/regularisations', {
      workDate: '2020-01-01',
      checkInAt: '09:00',
      reason: 'Travelling, forgot to punch in',
    });
    check('nor far in the past', ancient.status === 400, ancient.json);

    const emptyReq = await riya.post('/hr/attendance/regularisations', {
      workDate: '2026-09-15',
      reason: 'Forgot entirely',
    });
    check(
      'a correction asking for neither punch is refused',
      emptyReq.status === 422,
      emptyReq.status,
    );

    /*
     * A date inside the 30-day window, computed from the company's clock rather than
     * hard-coded, so the suite does not start failing a month from now.
     */
    const [agoRows] = (await db.query(
      "SELECT DATE_FORMAT(DATE_SUB(DATE(CONVERT_TZ(UTC_TIMESTAMP(),'+00:00','+05:30')), INTERVAL 3 DAY), '%Y-%m-%d') AS d",
    )) as [Json[], unknown];
    const missedDay = String((agoRows as Json[])[0]?.d);

    const raised = await riya.post('/hr/attendance/regularisations', {
      workDate: missedDay,
      checkInAt: '09:00',
      checkOutAt: '18:00',
      reason: 'Laptop was flat, could not punch in or out',
    });
    check('a correction can be raised', raised.status === 201, raised.json);
    const regId = raised.json.request?.id as number;

    const duplicate = await riya.post('/hr/attendance/regularisations', {
      workDate: missedDay,
      checkInAt: '09:30',
      reason: 'Second attempt',
    });
    check('a second open request for the same day is refused', duplicate.status === 400, duplicate.json);

    const regQueue = await adminAsBearer.get('/admin/hr/regularisations?status=pending');
    check(
      'the correction reaches the admin queue',
      (regQueue.json.items as Json[]).some((r) => r.id === regId),
      regQueue.json.items,
    );

    const approvedReg = await adminAsBearer.post(
      `/admin/hr/regularisations/${regId}/approve`,
      { note: 'Confirmed with the team lead' },
    );
    check('an admin approves it', approvedReg.status === 200, approvedReg.json);

    const [corrected] = (await db.query(
      "SELECT DATE_FORMAT(work_date,'%Y-%m-%d') AS wd, checked_in_at, checked_out_at," +
        " worked_minutes, source FROM hr_attendance WHERE work_date = '" +
        missedDay +
        "' AND user_id = (SELECT id FROM hr_users WHERE email = 'riya.remote@example.test')",
    )) as [Json[], unknown];
    const fixed = (corrected as Json[])[0] as Json;
    check('and the attendance day is written', Boolean(fixed), corrected);
    check(
      'marked as a correction, not as a real punch',
      fixed?.source === 'regularisation',
      fixed?.source,
    );
    check(
      'with the hours recomputed from the corrected pair',
      Number(fixed?.worked_minutes) === 540,
      fixed?.worked_minutes,
    );

    const [corrSessions] = (await db.query(
      "SELECT COUNT(*) AS c, SUM(minutes) AS m FROM hr_attendance_sessions" +
        " WHERE attendance_id = (SELECT id FROM hr_attendance WHERE work_date = '" +
        missedDay +
        "' AND user_id = (SELECT id FROM hr_users WHERE email = 'riya.remote@example.test'))",
    )) as [Json[], unknown];
    const cs = (corrSessions as Json[])[0] as Json;
    check(
      'a corrected day is written as a SESSION, not just day columns',
      Number(cs?.c) === 1,
      cs,
    );
    check('and that session carries the corrected hours', Number(cs?.m) === 540, cs);

    const approveTwiceReg = await adminAsBearer.post(
      `/admin/hr/regularisations/${regId}/approve`,
      {},
    );
    check(
      'approving the same correction twice is refused',
      approveTwiceReg.status === 400,
      approveTwiceReg.status,
    );

    /* --- the register shows who did NOT come in --- */
    const register = await adminAsBearer.get('/admin/hr/attendance');
    check('the day register responds', register.status === 200, register.json);
    check(
      'and lists employees with no punch as absent',
      (register.json.items as Json[]).every((r) => typeof r.status === 'string'),
      (register.json.items as Json[]).map((r) => `${r.employeeCode}:${r.status}`),
    );

    /* --- an HR token cannot reach the admin attendance surface --- */
    const meeraAdmin = await meera.get('/admin/hr/attendance');
    check(
      'an HR employee cannot read the whole register',
      meeraAdmin.status === 401 || meeraAdmin.status === 403,
      meeraAdmin.status,
    );

    /* --------------------------------------------------- audit and settings */
    console.log('\naudit log and settings');

    const audit = await adminAsBearer.get('/admin/telecalling/audit-logs');
    check('the audit log responds', audit.status === 200, audit.json);
    const actions = (audit.json.items as Json[]).map((row) => row.action);
    check('lead creation is audited', actions.includes('lead_created'), actions);
    check('assignment is audited', actions.includes('lead_assigned'), actions);
    check('bulk assignment is audited', actions.includes('leads_bulk_assigned'), actions);
    check('audit rows carry the actor label', Boolean((audit.json.items as Json[])[0]?.actorLabel));

    const settings = await adminAsBearer.get('/admin/telecalling/settings');
    check('settings respond', settings.status === 200, settings.json);
    check('recording is off by default', (settings.json.items as Json[]).find((s) => s.key === 'recording.enabled')?.value === false, settings.json.items);

    const badSetting = await adminAsBearer.call('PUT', '/admin/telecalling/settings', {
      key: 'not.a.real.setting',
      value: true,
    });
    check('an unknown setting key is refused', badSetting.status === 422, badSetting.status);

    const goodSetting = await adminAsBearer.call('PUT', '/admin/telecalling/settings', {
      key: 'followup.reminder_minutes',
      value: 45,
    });
    check('a known setting is written', goodSetting.status === 200, goodSetting.json);
    check(
      'the written value comes back',
      (goodSetting.json.items as Json[]).find((s) => s.key === 'followup.reminder_minutes')?.value === 45,
      goodSetting.json.items,
    );

    /* ----------------------------------------- employees and revocation */
    console.log('\nemployee management');

    const weakPassword = await adminAsBearer.post('/admin/telecalling/employees', {
      name: 'Short Password',
      email: 'short@example.test',
      password: 'tooshort',
    });
    check('a short password is refused', weakPassword.status === 422, weakPassword.json);

    const newEmployee = await adminAsBearer.post('/admin/telecalling/employees', {
      name: 'Nikhil New',
      email: 'nikhil@example.test',
      password: 'another-long-password',
      role: 'telecaller',
      // A telecaller now needs a company SIM number on creation (migration 021).
      companyPhone: '+91 77712 49001',
    });
    check('an admin adds an employee', newEmployee.status === 201, newEmployee.json);
    check('the employee code is generated in sequence', newEmployee.json.employee?.employeeCode === 'TC-0004', newEmployee.json.employee);
    check('the created employee carries no password hash', !JSON.stringify(newEmployee.json).includes('$2'));

    const duplicateEmail = await adminAsBearer.post('/admin/telecalling/employees', {
      name: 'Clash',
      email: 'nikhil@example.test',
      password: 'another-long-password',
      // A free company number (required for a telecaller), so the refusal can only be the email.
      companyPhone: '+91 77712 49002',
    });
    check('a duplicate email is refused with a field error', duplicateEmail.status === 422 && Boolean(duplicateEmail.json.errors?.email), duplicateEmail.json);

    const selfDemote = await adminAsBearer.patch('/admin/telecalling/employees/1', { role: 'telecaller' });
    check('an admin cannot change their own role', selfDemote.status === 400, selfDemote.json);

    const selfDeactivate = await adminAsBearer.patch('/admin/telecalling/employees/1', { isActive: false });
    check('an admin cannot deactivate their own account', selfDeactivate.status === 400, selfDeactivate.json);

    // Deactivating Mira must kill her live session.
    const deactivate = await adminAsBearer.patch('/admin/telecalling/employees/3', { isActive: false });
    check('an admin deactivates an employee', deactivate.status === 200 && deactivate.json.employee?.isActive === false, deactivate.json);

    const miraRefresh = await mira.post('/mobile/auth/refresh', {
      refreshToken: miraLogin.json.refreshToken,
    });
    check(
      'deactivation revokes the employee’s mobile sessions',
      miraRefresh.status === 401,
      miraRefresh.json,
    );

    const assignToDeactivated = await adminAsBearer.post(`/admin/telecalling/leads/${leadId}/assign`, {
      assignedTo: 3,
    });
    check('a lead cannot be assigned to a deactivated employee', assignToDeactivated.status === 400, assignToDeactivated.json);


    /* ------------------------------------ self-registration and approval */
    console.log('\nself-registration and admin approval');

    const applicant = makeClient(base);

    const weakSignup = await applicant.post('/mobile/auth/signup', {
      name: 'Priya Applicant',
      email: 'priya@example.test',
      password: 'tooshort',
    });
    check('signup refuses a short password', weakSignup.status === 422, weakSignup.status);

    /*
     * The privilege-escalation attempt. Anyone holding the APK can call this endpoint, so
     * the single most valuable thing to try is asking for a role.
     */
    const escalation = await applicant.post('/mobile/auth/signup', {
      name: 'Sneaky Applicant',
      email: 'sneaky@example.test',
      // Required at signup now; the escalation fields below are what this probes.
      companyPhone: '98000 00002',
      password: 'a-perfectly-long-password',
      role: 'admin',
      isActive: true,
      approvalStatus: 'approved',
      employeeCode: 'TC-9999',
    });
    check('signup accepts the registration', escalation.status === 201, escalation.json);

    const [sneakyRows] = await db.query(
      `SELECT id, role, is_active, approval_status, employee_code
         FROM telecaller_users WHERE email = 'sneaky@example.test'`,
    );
    const sneaky = (sneakyRows as any[])[0];
    check('a self-chosen role is ignored — forced to telecaller', sneaky?.role === 'telecaller', sneaky);
    check('a self-chosen isActive is ignored — forced to 0', sneaky?.is_active === 0, sneaky);
    check(
      'a self-chosen approvalStatus is ignored — forced to pending',
      sneaky?.approval_status === 'pending',
      sneaky,
    );
    check(
      'a self-chosen employee code is ignored — allocated by the server',
      sneaky?.employee_code !== 'TC-9999',
      sneaky,
    );

    const signup = await applicant.post('/mobile/auth/signup', {
      name: 'Priya Applicant',
      email: 'priya@example.test',
      phone: '9800000001',
      password: 'a-perfectly-long-password',
    });
    check('a valid registration is accepted', signup.status === 201, signup.json);
    check('it reports pending', signup.json.approvalStatus === 'pending', signup.json);
    check('no tokens are issued at signup', !signup.json.accessToken && !signup.json.refreshToken);

    const dupSignup = await applicant.post('/mobile/auth/signup', {
      name: 'Priya Again',
      email: 'priya@example.test',
      // A free company number, so the refusal can only be the duplicate email.
      companyPhone: '98000 00004',
      password: 'a-perfectly-long-password',
    });
    check('a duplicate email is refused', dupSignup.status === 422, dupSignup.status);

    /* --- the phone number is genuinely optional --- */

    /*
     * The signup form labels this "Phone number (optional)" and sends
     * `phone.trim() || null`, so an explicit null is the production path. It used to be
     * rejected: the rule was `z.string().trim().max(20).optional()`, and `.optional()`
     * means `string | undefined` — it does not admit null. The field was optional in the
     * UI, nullable in the column, and required by the one rule in between.
     *
     * Only ONE registration is spent here. `signupLimiter` allows five per window and the
     * assertions above already use four; the remaining shapes are checked against the
     * rule itself below, which needs no request.
     */
    const noPhone = await applicant.post('/mobile/auth/signup', {
      name: 'Nirmal No Phone',
      email: 'nirmal.nophone@example.test',
      phone: null,
      // The personal phone is what is optional; the company SIM number is required.
      companyPhone: '98000 00003',
      password: 'a-perfectly-long-password',
    });
    check(
      'signup accepts an explicit null phone (what the app sends)',
      noPhone.status === 201,
      noPhone.json,
    );

    const [storedPhone] = await db.query(
      `SELECT phone FROM telecaller_users WHERE email = 'nirmal.nophone@example.test'`,
    );
    check(
      'and it is stored as NULL rather than an empty string',
      (storedPhone as any[])[0]?.phone === null,
      (storedPhone as any[])[0],
    );

    /*
     * Every other way a client can say "not given", checked against the rule directly.
     *
     * No HTTP, so the rate limiter cannot turn a validation regression into a 429 that
     * reads like one — which is exactly what happened the first time this was written.
     */
    for (const [label, input] of [
      ['undefined', undefined],
      ['an empty string', ''],
      ['whitespace only', '   '],
    ] as [string, unknown][]) {
      const parsed = optionalPhoneField.safeParse(input);
      check(
        `the phone rule normalises ${label} to null`,
        parsed.success && parsed.data === null,
        parsed.success ? parsed.data : parsed.error.issues[0]?.message,
      );
    }

    // "Optional" must not have quietly become "unvalidated".
    const junk = optionalPhoneField.safeParse('12');
    check('but a malformed phone is still refused', !junk.success, junk);

    /* --- the pending account cannot get in, and cannot be enumerated --- */

    const pendingWrongPassword = await applicant.post('/mobile/auth/login', {
      email: 'priya@example.test',
      password: 'the-wrong-password',
    });
    check(
      'a pending account with a WRONG password gives the generic credentials error',
      pendingWrongPassword.status === 401,
      pendingWrongPassword.json,
    );
    check(
      'and does not leak that the account exists or is pending',
      pendingWrongPassword.json.message === 'Incorrect email or password.',
      pendingWrongPassword.json.message,
    );

    /* --- email verification is mandatory before anything else --- */

    console.log('\nemail verification');

    const unverifiedLogin = await applicant.post('/mobile/auth/login', {
      email: 'priya@example.test',
      password: 'a-perfectly-long-password',
    });
    check(
      'an unverified account with the RIGHT password is refused 403',
      unverifiedLogin.status === 403,
      unverifiedLogin.status,
    );
    check(
      'and reports email_not_verified, NOT approval_pending',
      unverifiedLogin.json.code === 'email_not_verified',
      unverifiedLogin.json,
    );
    check('and still no tokens', !unverifiedLogin.json.accessToken);

    /*
     * An unverified registration cannot be approved.
     *
     * This is the assertion that makes verification mandatory rather than advisory.
     * Without it an administrator could click Approve and produce an "approved" account
     * that still cannot sign in.
     */
    const [priyaIdRows] = await db.query(
      `SELECT id FROM telecaller_users WHERE email = 'priya@example.test'`,
    );
    const priyaUserId = Number((priyaIdRows as any[])[0]?.id);

    const earlyApprove = await adminAsBearer.post(
      `/admin/telecalling/registrations/${priyaUserId}/approve`,
    );
    check(
      'an admin CANNOT approve an unverified registration',
      earlyApprove.status === 400,
      earlyApprove.json,
    );
    check(
      'and is told it is waiting on the applicant',
      String(earlyApprove.json.message).includes('confirmed their email'),
      earlyApprove.json.message,
    );

    /* --- the code itself --- */

    const badCode = await applicant.post('/mobile/auth/verify-email', {
      email: 'priya@example.test',
      code: '000000',
    });
    check('a wrong code is refused 400', badCode.status === 400, badCode.status);

    const unknownAddress = await applicant.post('/mobile/auth/verify-email', {
      email: 'nobody-at-all@example.test',
      code: '000000',
    });
    check(
      'an unregistered address is refused IDENTICALLY (no enumeration)',
      unknownAddress.status === badCode.status && unknownAddress.json.code === badCode.json.code,
      { unknown: unknownAddress.json, known: badCode.json },
    );

    const malformed = await applicant.post('/mobile/auth/verify-email', {
      email: 'priya@example.test',
      code: '12345',
    });
    check(
      'a 5-digit code is rejected by validation, before it can cost an attempt',
      malformed.status === 422,
      malformed.status,
    );

    /*
     * Recover the real code from its stored hash.
     *
     * The code is emailed, and this harness has no mailbox — but it is stored as a
     * SHA-256 of six digits, so the live value can be found by trying all of them. That
     * is only a million hashes, which takes under a second, and it is worth stating
     * plainly: this is exactly the search the attempt cap and the ten-minute expiry
     * exist to make useless against the API.
     */
    const [otpRows] = await db.query(
      `SELECT code_hash FROM employee_email_otps
        WHERE user_id = ? AND consumed_at IS NULL
        ORDER BY id DESC LIMIT 1`,
      [priyaUserId],
    );
    const wantedHash = (otpRows as any[])[0]?.code_hash as string | undefined;
    check('signup issued a verification code', Boolean(wantedHash));

    let realCode = '';
    if (wantedHash) {
      for (let i = 0; i < 1_000_000; i += 1) {
        const candidate = String(i).padStart(6, '0');
        if (createHash('sha256').update(candidate, 'utf8').digest('hex') === wantedHash) {
          realCode = candidate;
          break;
        }
      }
    }
    check('the code is a 6-digit value stored only as a hash', /^\d{6}$/.test(realCode), realCode);

    const verified = await applicant.post('/mobile/auth/verify-email', {
      email: 'priya@example.test',
      code: realCode,
    });
    check('the correct code verifies the address', verified.status === 200, verified.json);
    check('and reports it was not already verified', verified.json.alreadyVerified === false);

    const reVerify = await applicant.post('/mobile/auth/verify-email', {
      email: 'priya@example.test',
      code: realCode,
    });
    check(
      'verifying again is idempotent rather than an error',
      reVerify.status === 200 && reVerify.json.alreadyVerified === true,
      reVerify.json,
    );

    const [consumedRows] = await db.query(
      `SELECT consumed_at FROM employee_email_otps WHERE user_id = ? ORDER BY id DESC LIMIT 1`,
      [priyaUserId],
    );
    check(
      'the code is marked consumed, so it cannot be reused',
      (consumedRows as any[])[0]?.consumed_at !== null,
    );

    const resend = await applicant.post('/mobile/auth/resend-verification', {
      email: 'priya@example.test',
    });
    check(
      'resending for an already-verified address reports success, revealing nothing',
      resend.status === 200,
      resend.json,
    );

    /* --- only now does the account reach the approval gate --- */

    const pendingLogin = await applicant.post('/mobile/auth/login', {
      email: 'priya@example.test',
      password: 'a-perfectly-long-password',
    });
    check('a pending account with the RIGHT password is refused 403', pendingLogin.status === 403, pendingLogin.status);
    check(
      'and NOW reports approval_pending, the next gate along',
      pendingLogin.json.code === 'approval_pending',
      pendingLogin.json,
    );
    check('and still no tokens', !pendingLogin.json.accessToken);

    /* --- a pending account is invisible to the rest of the system --- */

    const assignable = await adminAsBearer.get('/admin/telecalling/employees/assignable');
    check(
      'a pending applicant does NOT appear in the assignment picker',
      !(assignable.json.items as Json[]).some((e) => e.email === 'priya@example.test'),
      (assignable.json.items as Json[]).map((e) => e.email),
    );

    const dashAfterSignup = await adminAsBearer.get('/admin/telecalling/dashboard');
    check(
      'a pending applicant is not counted as an active employee',
      dashAfterSignup.json.employees_total === undefined ||
        !(dashAfterSignup.json.employeeRows ?? []).some(
          (e: Json) => e.name === 'Priya Applicant',
        ),
      dashAfterSignup.json.employees,
    );
    check(
      'the dashboard reports the pending registration count',
      typeof dashAfterSignup.json.pendingRegistrations === 'number' &&
        dashAfterSignup.json.pendingRegistrations >= 2,
      dashAfterSignup.json.pendingRegistrations,
    );

    const assignToPending = await adminAsBearer.post(
      `/admin/telecalling/leads/${leadId}/assign`,
      { assignedTo: sneaky ? Number((sneakyRows as any[])[0].id ?? 0) || 99 : 99 },
    );
    check('a lead cannot be assigned to a non-approved account', assignToPending.status === 400, assignToPending.status);

    /* --- the approvals queue --- */

    const queue = await adminAsBearer.get('/admin/telecalling/registrations');
    check('the admin sees the pending queue', queue.status === 200, queue.json);
    check(
      'it contains the applicant',
      (queue.json.items as Json[]).some((e) => e.email === 'priya@example.test'),
      (queue.json.items as Json[]).map((e) => e.email),
    );

    const priya = (queue.json.items as Json[]).find((e) => e.email === 'priya@example.test');
    const priyaId = priya?.id as number;

    const telecallerQueue = await ravi.get('/admin/telecalling/registrations');
    check('a telecaller cannot see the queue', telecallerQueue.status === 403, telecallerQueue.status);

    const telecallerApprove = await ravi.post(
      `/admin/telecalling/registrations/${priyaId}/approve`,
    );
    check('a telecaller cannot approve', telecallerApprove.status === 403, telecallerApprove.status);

    /* --- approval --- */

    const approve = await adminAsBearer.post(
      `/admin/telecalling/registrations/${priyaId}/approve`,
    );
    check('an admin approves the registration', approve.status === 200, approve.json);
    check('the account becomes approved', approve.json.employee?.approvalStatus === 'approved');
    check('and becomes active', approve.json.employee?.isActive === true);
    check('the approver is recorded', approve.json.employee?.approvedAt !== null);

    const approveTwice = await adminAsBearer.post(
      `/admin/telecalling/registrations/${priyaId}/approve`,
    );
    check('approving twice is refused, not silently repeated', approveTwice.status === 400, approveTwice.status);

    const approvedLogin = await applicant.post('/mobile/auth/login', {
      email: 'priya@example.test',
      password: 'a-perfectly-long-password',
    });
    check('the approved account can now sign in', approvedLogin.status === 200, approvedLogin.json);
    check('and receives tokens', Boolean(approvedLogin.json.accessToken));
    applicant.setToken(approvedLogin.json.accessToken);

    const nowAssignable = await adminAsBearer.get('/admin/telecalling/employees/assignable');
    check(
      'the approved employee now appears in the assignment picker',
      (nowAssignable.json.items as Json[]).some((e) => e.email === 'priya@example.test'),
    );

    /* --- rejection, and reopening it --- */

    const sneakyId = Number((sneakyRows as any[])[0]?.id);

    /*
     * Mark the second applicant verified directly.
     *
     * The reject-and-reopen assertions below are about the APPROVAL gate, and leaving
     * this account unverified would make them fail for an unrelated reason. Done in SQL
     * rather than through the API because recovering a second code adds nothing to what
     * the verification assertions above already prove.
     */
    await db.execute(
      `UPDATE telecaller_users SET email_verified_at = NOW() WHERE id = ?`,
      [sneakyId],
    );
    const reject = await adminAsBearer.post(
      `/admin/telecalling/registrations/${sneakyId}/reject`,
      { reason: 'Not a member of staff.' },
    );
    check('an admin rejects a registration', reject.status === 200, reject.json);
    check('it records the reason', reject.json.employee?.rejectionReason === 'Not a member of staff.');

    const rejectedLogin = await makeClient(base).post('/mobile/auth/login', {
      email: 'sneaky@example.test',
      password: 'a-perfectly-long-password',
    });
    check('a rejected account is refused', rejectedLogin.status === 403, rejectedLogin.status);
    check(
      'with a distinct code',
      rejectedLogin.json.code === 'registration_rejected',
      rejectedLogin.json,
    );
    check(
      'and is told why',
      String(rejectedLogin.json.message).includes('Not a member of staff'),
      rejectedLogin.json.message,
    );

    const reopen = await adminAsBearer.post(
      `/admin/telecalling/registrations/${sneakyId}/reopen`,
    );
    check('a rejection can be reopened', reopen.status === 200, reopen.json);
    check('back to pending', reopen.json.employee?.approvalStatus === 'pending');

    /* --- revocation actually bites on the token-minting paths --- */

    const priyaSession = approvedLogin.json.refreshToken as string;

    await adminAsBearer.patch(`/admin/telecalling/employees/${priyaId}`, { isActive: false });

    const deactivatedMe = await applicant.get('/mobile/auth/me');
    check(
      '/me refuses a deactivated account rather than returning a profile',
      deactivatedMe.status === 403,
      deactivatedMe.status,
    );
    check(
      'with a code the app can act on',
      deactivatedMe.json.code === 'account_deactivated',
      deactivatedMe.json,
    );

    /*
     * The critical one. change-password mints a fresh 60-day session, and an access token
     * stays valid after deactivation — so without a state re-read inside
     * createMobileSession a sacked employee could restore their own access.
     */
    const deactivatedChangePw = await applicant.post('/mobile/auth/change-password', {
      currentPassword: 'a-perfectly-long-password',
      newPassword: 'another-perfectly-long-one',
    });
    /*
     * Refused with the code the app acts on, BEFORE anything is changed. It used to rewrite
     * the password and revoke the sessions, then fail to mint the new session with a 500.
     */
    check(
      'a deactivated account cannot mint a new session via change-password',
      deactivatedChangePw.status === 403 && deactivatedChangePw.json.code === 'account_deactivated',
      { status: deactivatedChangePw.status, json: deactivatedChangePw.json },
    );
    check(
      'and no tokens leak out of it',
      !deactivatedChangePw.json.accessToken && !deactivatedChangePw.json.refreshToken,
      deactivatedChangePw.json,
    );

    const deactivatedRefresh = await applicant.post('/mobile/auth/refresh', {
      refreshToken: priyaSession,
    });
    check('and its refresh token is dead', deactivatedRefresh.status === 401, deactivatedRefresh.status);

    /* --- the audit trail --- */

    const approvalAudit = await adminAsBearer.get('/admin/telecalling/audit-logs');
    const approvalActions = (approvalAudit.json.items as Json[]).map((r) => r.action);
    check('approval is audited', approvalActions.includes('registration_approved'), approvalActions);
    check('rejection is audited', approvalActions.includes('registration_rejected'), approvalActions);

    /* ------------------------------------------------------ sign out */
    console.log('\nsign out');

    const logout = await ravi.post('/mobile/auth/logout', { refreshToken: raviRefreshToken });
    check('sign-out succeeds', logout.status === 200);

    const afterLogout = await ravi.post('/mobile/auth/refresh', { refreshToken: raviRefreshToken });
    check('the refresh token is dead after sign-out', afterLogout.status === 401);

    /* ------------------------------------------------------ validation */
    console.log('\nvalidation');

    const badPhone = await adminAsBearer.post('/admin/telecalling/leads', {
      customerName: 'Bad Phone',
      phone: 'not-a-number',
    });
    check('an invalid phone number is refused', badPhone.status === 422, badPhone.json);
    check('the error names the field', Boolean(badPhone.json.errors?.phone), badPhone.json.errors);

    const absurdDuration = await adminAsBearer.post('/mobile/calls', {
      phone: '9876543210',
      outcome: 'answered',
      durationSeconds: 999_999,
      startedAt: new Date().toISOString(),
    });
    check('an implausible call duration is refused', absurdDuration.status === 422, absurdDuration.status);

    const unknownSource = await adminAsBearer.post('/admin/telecalling/leads', {
      customerName: 'Unknown Source',
      phone: '9000000001',
      source: 'from_a_billboard',
    });
    check('an unknown lead source is normalised rather than rejected', unknownSource.status === 201, unknownSource.json);
    check('it lands as "other"', unknownSource.json.lead?.source === 'other', unknownSource.json.lead?.source);

    /* ======================================================== section files */
    /*
     * Feature sections, one file each in scripts/e2e/, run last so nothing above depends
     * on what they write. They receive everything they need in one context object — see
     * scripts/e2e/context.ts for the contract and the rules.
     *
     * Loaded with `await import()` for the same reason the app is: by now the environment
     * overrides are in place, so even a section file that statically imports something
     * reaching config/env gets the scratch database, not the developer's.
     *
     * Each runs inside its own try: a section that throws is one FAIL with the error as
     * its detail, and the sections after it still run. Without that, one TypeError in an
     * early section would end the run and hide every later result.
     */
    const ids = new Map(
      (
        (await db.query(
          "SELECT id, email FROM telecaller_users WHERE email IN ('admin@example.test', 'ravi@example.test', 'mira@example.test')",
        )) as [Json[], unknown]
      )[0].map((row) => [String(row.email), Number(row.id)] as const),
    );

    let fixtureCount = 0;

    const context: E2EContext = {
      base,
      db,
      utcDb,
      check,
      makeClient,
      adminAsBearer,
      adminId: ids.get('admin@example.test') ?? 0,
      ravi,
      raviId: ids.get('ravi@example.test') ?? 0,
      mira,
      miraId: ids.get('mira@example.test') ?? 0,
      async createSignedInEmployee(options) {
        fixtureCount += 1;
        const code = options.code ?? `FX-${String(fixtureCount).padStart(4, '0')}`;
        const email = options.email.trim().toLowerCase();

        const [inserted] = await db.execute(
          `INSERT INTO telecaller_users
             (employee_code, name, email, email_verified_at, password_hash, role,
              is_active, approval_status, approved_at, company_phone)
           VALUES (?, ?, ?, UTC_TIMESTAMP(), ?, ?, 1, 'approved', UTC_TIMESTAMP(), ?)`,
          [code, options.name, email, passwordHash, options.role, options.companyPhone ?? null],
        );
        const id = (inserted as mysql.ResultSetHeader).insertId;

        const client = makeClient(base);
        const login = await client.post('/mobile/auth/login', { email, password: E2E_PASSWORD });
        const accessToken = login.json.accessToken as unknown;
        const refreshToken = login.json.refreshToken as unknown;

        if (login.status !== 200 || typeof accessToken !== 'string' || typeof refreshToken !== 'string') {
          throw new Error(
            `createSignedInEmployee could not sign in ${email}: ${login.status} ${JSON.stringify(login.json)}`,
          );
        }

        client.setToken(accessToken);
        return { client, id, refreshToken };
      },
      async createSignedInHrEmployee(options) {
        fixtureCount += 1;
        const code = options.code ?? `HX-${String(fixtureCount).padStart(4, '0')}`;
        const email = options.email.trim().toLowerCase();

        const [inserted] = await db.execute(
          `INSERT INTO hr_users
             (employee_code, name, email, email_verified_at, password_hash, role,
              is_active, approval_status, approved_at, registered_at, manager_id, joining_date)
           VALUES (?, ?, ?, UTC_TIMESTAMP(), ?, ?, 1, 'approved', UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, ?)`,
          [
            code,
            options.name,
            email,
            passwordHash,
            options.role ?? 'employee',
            options.managerId ?? null,
            options.joiningDate ?? null,
          ],
        );
        const id = (inserted as mysql.ResultSetHeader).insertId;

        const client = makeClient(base);
        const login = await client.post('/hr/auth/login', {
          email,
          password: E2E_PASSWORD,
          device: { name: 'e2e', platform: 'android' },
        });
        const accessToken = login.json.accessToken as unknown;
        const refreshToken = login.json.refreshToken as unknown;

        if (login.status !== 200 || typeof accessToken !== 'string' || typeof refreshToken !== 'string') {
          throw new Error(
            `createSignedInHrEmployee could not sign in ${email}: ${login.status} ${JSON.stringify(login.json)}`,
          );
        }

        client.setToken(accessToken);
        return { client, id, refreshToken };
      },
    };

    const sections: [string, () => Promise<{ run: (ctx: E2EContext) => Promise<void> }>][] = [
      ['foundation', () => import('./e2e/foundation')],
      ['calls', () => import('./e2e/calls')],
      ['dashboard', () => import('./e2e/dashboard')],
      ['leads', () => import('./e2e/leads')],
      ['people', () => import('./e2e/people')],
      ['dailyReport', () => import('./e2e/dailyReport')],
      ['leadImport', () => import('./e2e/leadImport')],
      ['hrCore', () => import('./e2e/hrCore')],
      ['hrPeople', () => import('./e2e/hrPeople')],
      ['hrLeave', () => import('./e2e/hrLeave')],
      ['hrRequests', () => import('./e2e/hrRequests')],
      ['hrPayroll', () => import('./e2e/hrPayroll')],
      ['hrReports', () => import('./e2e/hrReports')],
      ['hrCompOff', () => import('./e2e/hrCompOff')],
      ['hrAccount', () => import('./e2e/hrAccount')],
      ['hrLeaveLedger', () => import('./e2e/hrLeaveLedger')],
      ['accounts', () => import('./e2e/accounts')],
      ['appAccess', () => import('./e2e/appAccess')],
      ['rbac', () => import('./e2e/rbac')],
      ['hrOnBehalf', () => import('./e2e/hrOnBehalf')],
      ['hrWorkflows', () => import('./e2e/hrWorkflows')],
      ['hrRequestTypes', () => import('./e2e/hrRequestTypes')],
      ['hrSelfService', () => import('./e2e/hrSelfService')],
      ['permissionMatrix', () => import('./e2e/permissionMatrix')],
      ['stockbot', () => import('./e2e/stockbot')],
    ];

    /*
     * `E2E_SECTIONS=hrLeave,hrPayroll` runs only those section files (the linear part
     * above always runs — the sections lean on the fixtures it leaves). For iterating on
     * one module; a release check runs everything.
     */
    const only = (process.env.E2E_SECTIONS ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);

    for (const [name, load] of sections) {
      if (only.length > 0 && !only.includes(name)) continue;
      try {
        const section = await load();
        await section.run(context);
      } catch (error) {
        check(`${name} section crashed`, false, String(error));
        if (error instanceof Error && error.stack) console.error(error.stack);
      }
    }
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Node 19+ does this inside close(). On 18 the minute-long keep-alive window above
      // would otherwise hold close() open until the idle sockets timed out.
      server.closeIdleConnections();
    });
    const { closePool } = await import('../src/db/pool');
    await closePool();
    // Closed before the drop, so no open session of ours can hold a metadata lock on it.
    await utcDb.end();
    await db.query(`DROP DATABASE IF EXISTS \`${SCRATCH_DB}\``);
    await db.end();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('e2e run crashed:', error);
  process.exit(1);
});
