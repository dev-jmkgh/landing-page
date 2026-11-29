import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

/**
 * Environment files, layered.
 *
 * `dotenv.config()` on its own reads only `.env`, which meant `backend/.env.production`
 * was a dead file: it could hold a complete, correct production configuration and the
 * server would ignore every line of it. That is how `API_PUBLIC_URL` came to be missing
 * in production while looking present in the repo.
 *
 * The order matches what the frontend's Next build already does, so both halves of the
 * deployment behave the same way:
 *
 *     .env.<NODE_ENV>   overrides   .env
 *
 * `NODE_ENV` is read from the real process environment rather than from a file, which is
 * what makes this work: the systemd unit sets `Environment=NODE_ENV=production` before
 * node starts, so the value is known before any file is parsed. Falling back to
 * 'development' keeps a bare `node dist/server.js` behaving as it always has.
 *
 * A missing file is not an error — `dotenv.config` simply reports one and carries on —
 * so a server that keeps everything in `.env` is unaffected by this.
 */
const nodeEnv = process.env.NODE_ENV ?? 'development';

dotenv.config();
dotenv.config({ path: `.env.${nodeEnv}`, override: true });

/**
 * Environment configuration.
 *
 * Everything the API needs is validated once, at startup, so a misconfigured
 * deployment fails immediately and loudly instead of at the first request.
 */

const booleanish = z
  .string()
  .transform((value) => ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase()));

/**
 * An on/off switch whose ABSENCE means something: `undefined` hands the decision to a
 * default computed below, and a blank value counts as absent.
 *
 * Stricter than `booleanish` on purpose. That one reads any unrecognised word as "off",
 * which is harmless for a proxy flag and wrong for a switch that decides whether a
 * production server emails the administrators every morning — `TELECALLING_REPORT_SCHEDULER=of`
 * must stop the server starting, not silently flip it to the default.
 */
const optionalSwitch = z
  .string()
  .optional()
  .transform((value, context) => {
    const normalised = (value ?? '').trim().toLowerCase();
    if (normalised === '') return undefined;
    if (['1', 'true', 'yes', 'on'].includes(normalised)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalised)) return false;
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Use 1 or 0 (or true/false, yes/no, on/off), or leave it unset for the default.',
    });
    return z.NEVER;
  });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  TRUST_PROXY: booleanish.default('0'),

  APP_URL: z.string().url().default('http://localhost:3000'),

  /**
   * Where this API is reachable from outside — https://api.example.com in production.
   *
   * Needed because the admin notification email carries a resume download link, and a
   * link in an email has to be absolute and has to point at the API host rather than
   * the website. Defaults to localhost, which is right in development and wrong in
   * production, so it is checked at startup.
   */
  API_PUBLIC_URL: z.string().url().default('http://localhost:5000'),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),

  DATABASE_URL: z.string().optional(),
  DB_HOST: z.string().default('localhost'),
  DB_PORT: z.coerce.number().int().positive().default(3306),
  DB_USER: z.string().default('root'),
  DB_PASSWORD: z.string().default(''),
  DB_NAME: z.string().default('jmk_global'),
  DB_CONNECTION_LIMIT: z.coerce.number().int().positive().max(50).default(10),

  /**
   * Which transport actually sends. 'smtp' is Gmail (or any SMTP server);
   * 'ses' is Amazon SES through the same nodemailer interface, so the templates,
   * attachments and delivery reporting are identical either way.
   */
  MAIL_PROVIDER: z.enum(['smtp', 'ses']).default('smtp'),

  /**
   * Region for SES. Not a secret.
   *
   * There are deliberately no AWS credential variables here. The AWS SDK resolves
   * credentials through its own provider chain — environment, shared config file,
   * then the EC2 instance role — so an instance profile works with no code change
   * and no key ever passes through this file, gets logged, or reaches a diagnostic.
   */
  AWS_REGION: z.string().default('ap-south-1'),

  SMTP_HOST: z.string().default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  SMTP_SECURE: booleanish.default('true'),
  SMTP_USER: z.string().default(''),
  SMTP_PASSWORD: z.string().default(''),
  SMTP_FROM_NAME: z.string().default('JMK Global Holdings Website'),
  /**
   * The From address. Falls back per provider — see the resolved config below.
   * On SES this must be an identity verified in the sending region, or SES refuses
   * the message outright.
   */
  SMTP_FROM_EMAIL: z.string().default(''),

  /**
   * The single source of truth for administrative notification recipients — website
   * enquiries, career applications and the daily telecalling report alike.
   * Comma-separated; every address receives every notification. No address is
   * hard-coded as a default.
   */
  ADMIN_EMAILS: z.string().default(''),

  /**
   * Whether THIS process runs the clock that sends the daily telecalling report.
   *
   * Unset means on under NODE_ENV=production and off everywhere else, so `npm run dev` on
   * a laptop whose .env holds real SMTP credentials never mails the administrators on a
   * timer. Set it to 0 on a staging server or any copy of production data: the database
   * claim stops two processes sharing one database from sending twice, but it cannot
   * stop a second database from sending its own copy.
   */
  TELECALLING_REPORT_SCHEDULER: optionalSwitch,
  /** HR reminders and the missing-punch sweep. On by default only in production. */
  HR_SCHEDULER: optionalSwitch,
  /**
   * Whether this process watches the server's free disk space and emails the developer
   * (SERVER_ALERT_EMAIL in config/constants.ts) when it runs low. On by default in
   * production: a full disk stopped MySQL and took the API down.
   */
  DISK_WATCH: optionalSwitch,

  /**
   * The opening-range breakout bot (modules/stockbot): whether THIS process runs its
   * trading-day clock. Unset means on under NODE_ENV=production, where it still does
   * nothing until the ANGEL_* credentials below are present.
   */
  STOCKBOT_SCHEDULER: optionalSwitch,
  /**
   * Whether the bot emails ADMIN_EMAILS: the 09:15 levels, the breakouts and the "did not
   * run today" notices. Off unless set to 1 — the client asked for no emails. With it off
   * everything is still recorded and `npm run stockbot:prod -- status` shows it.
   */
  STOCKBOT_EMAILS: optionalSwitch,
  /**
   * The secret in the status page's address, `/api/stockbot/<token>`: a read-only page of
   * the day's levels and breakouts for the trader, who has no account in any JMK app.
   * At least 24 characters (`openssl rand -hex 24`); unset or shorter, the page is off.
   * Changing it revokes every copy of the old link.
   */
  STOCKBOT_VIEW_TOKEN: z.string().default(''),

  /**
   * Angel One SmartAPI login for the bot. Read only by modules/stockbot, validated there
   * (stockbot.config.ts) rather than here: a typo in a trading credential must switch the
   * bot off with a log line, not stop the website's API from starting.
   *
   * ANGEL_PIN is the account MPIN, ANGEL_TOTP_SECRET the base32 secret shown when TOTP
   * was enabled for SmartAPI. ANGEL_STATIC_IPS lists the IPs registered on the SmartAPI
   * app, comma-separated — Angel accepts orders only from those.
   */
  ANGEL_CLIENT_ID: z.string().default(''),
  ANGEL_PIN: z.string().default(''),
  ANGEL_TOTP_SECRET: z.string().default(''),
  ANGEL_API_KEY: z.string().default(''),
  ANGEL_STATIC_IPS: z.string().default(''),

  /** NSE or BSE: where a bare watchlist symbol, and a dual-listed holding, is tracked. */
  STOCKBOT_PREFERRED_EXCHANGE: z.string().default('NSE'),
  /**
   * Holds watchlists.json and the cached instrument list. Defaults to `stockbot` beside
   * UPLOAD_DIR, which on the server is inside the one directory the service may write.
   */
  STOCKBOT_DATA_DIR: z.string().default(''),

  /**
   * Sign-in identity for the fallback admin account. This is a *credential*, not a
   * notification recipient — it is deliberately not named ADMIN_EMAIL any more,
   * because one letter of difference from ADMIN_EMAILS is too easy to misread.
   * ADMIN_EMAIL is still accepted for existing deployments.
   */
  ADMIN_LOGIN_EMAIL: z.string().default(''),
  ADMIN_EMAIL: z.string().default(''),
  ADMIN_PASSWORD_HASH: z.string().default(''),
  JWT_SECRET: z.string().default(''),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().max(168).default(8),
  COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('lax'),

  /**
   * Mobile app session lifetimes.
   *
   * The access token is deliberately short. It is a stateless JWT, so the only way to
   * revoke one is to let it expire — and deactivating an employee mid-shift has to take
   * effect in minutes, not hours. The refresh token is long-lived but stored (hashed)
   * and rotated on every use, so it can be revoked instantly.
   */
  MOBILE_ACCESS_TTL_MINUTES: z.coerce.number().int().positive().max(1440).default(15),
  MOBILE_REFRESH_TTL_DAYS: z.coerce.number().int().positive().max(365).default(60),
  MOBILE_LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),

  RECAPTCHA_SECRET_KEY: z.string().default(''),
  RECAPTCHA_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.5),
  /** Reject the submission when Google cannot be reached. Default: fail open. */
  RECAPTCHA_FAIL_CLOSED: booleanish.default('0'),

  /**
   * Where resumes are kept. 'local' is the instance disk; 's3' is a bucket.
   *
   * A single EC2 box's disk is the one part of that deployment with nothing backing it
   * up — the nightly mysqldump does not cover uploaded files — so 's3' is the durable
   * choice in production.
   */
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),

  /** Required when STORAGE_DRIVER=s3. There is deliberately no default: a wrong bucket
   *  name is worse than a refusal to start. */
  S3_BUCKET: z.string().default(''),

  /** Key prefix inside the bucket, so resumes can carry their own lifecycle rule. */
  S3_PREFIX: z.string().default('resumes'),

  UPLOAD_DIR: z.string().default('storage/resumes'),
  MAX_UPLOAD_MB: z.coerce.number().positive().max(25).default(5),

  /**
   * The window for the limiters that exist to stop guessing: login, signup, email
   * verification, the public forms.
   *
   * Fifteen minutes, and it must stay long. "Five signups per window" is only a
   * meaningful barrier because the window is long — shortening it to a minute would let
   * the same attacker make sixty times as many attempts an hour while the configured
   * number stayed reassuringly small.
   *
   * The API-wide limiter deliberately does NOT use this. It is a capacity guard, not an
   * anti-guessing measure, and the two want opposite shapes.
   */
  RATE_LIMIT_WINDOW_MINUTES: z.coerce.number().positive().default(15),

  /**
   * The API-wide limiter: `GLOBAL_RATE_LIMIT_WINDOW_SECONDS` and
   * `RATE_LIMIT_MAX_REQUESTS` together.
   *
   * 120 requests a minute, per IP. This is a runaway-client backstop and a rough ceiling
   * on what one address can cost the server — it is not trying to identify anybody, so a
   * short window with a generous allowance is the right shape: a burst is normal, a
   * sustained flood is not, and an honest client that trips it recovers in under a minute
   * instead of being locked out for a quarter of an hour.
   *
   * It was 100 per FIFTEEN minutes, which is under seven a minute. The mobile app spends
   * that on a single launch, and every telecaller in an office shares one NAT address, so
   * the limiter was firing on ordinary work — while `mobileSyncLimiter`, sitting behind
   * it at 240 a minute, never got the chance to.
   *
   * Sizing: roughly ten telecallers behind one address, each averaging a dozen requests a
   * minute while actively working.
   */
  GLOBAL_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().positive().default(60),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(120),

  /**
   * Self-registrations per IP per window.
   *
   * Five, which is the right ceiling in production: a whole office shares one address
   * and nobody legitimately registers six accounts in a quarter of an hour.
   *
   * Configurable because the e2e harness needs it raised. It was hard-coded, and the
   * harness had to be rationed against it — tests written to fit a budget rather than to
   * cover the behaviour, which is the limiter shaping the suite instead of the suite
   * testing the product. Nothing asserts on this limiter, so lifting it there removes
   * false failures without removing coverage.
   */
  SIGNUP_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(5),
  FORM_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(5),
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  /** Forgotten-password requests and code entries, per IP per window (each counted apart). */
  PASSWORD_RESET_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),

  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment configuration:\n${issues}`);
}

const raw = parsed.data;
const isProduction = raw.NODE_ENV === 'production';

/**
 * In production a weak or missing signing secret would silently downgrade admin
 * authentication, so refuse to start instead.
 */
if (isProduction && raw.JWT_SECRET.length < 32) {
  throw new Error(
    'JWT_SECRET must be set to at least 32 characters in production. Generate one with:\n' +
      '  node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"',
  );
}

/**
 * A bucket name is not something to guess at. Uploading to the wrong bucket either
 * fails obscurely or, worse, succeeds into somewhere unintended — so refuse to start
 * rather than pick a default.
 */
if (raw.STORAGE_DRIVER === 's3' && !raw.S3_BUCKET.trim()) {
  throw new Error(
    'STORAGE_DRIVER=s3 requires S3_BUCKET to be set to the bucket name.\n' +
      '  The bucket must be private — resumes are personal data, served only through\n' +
      '  the authenticated admin download route and never by a public URL.',
  );
}


/**
 * The admin notification carries an absolute resume download link, so a localhost
 * value here produces an email whose link works only on the server itself.
 */
if (isProduction && raw.API_PUBLIC_URL.includes('localhost')) {
  console.warn(
    '[config] API_PUBLIC_URL still points at localhost. Resume download links in ' +
      'notification emails will not work. Set it to https://api.<your-domain>.',
  );
}


if (isProduction && !raw.ADMIN_PASSWORD_HASH && !raw.DATABASE_URL && !raw.DB_PASSWORD) {
  // Not fatal — the admin_users table may hold the credentials — but worth flagging.
  console.warn('[config] No ADMIN_PASSWORD_HASH set; admin sign-in relies on the admin_users table.');
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;

/**
 * Parses a comma-separated recipient list (ADMIN_EMAILS).
 *
 * Recipients are deliberately never hard-coded: an address baked into the source would
 * silently keep delivering to the wrong inbox after the business changes it. Invalid
 * entries are dropped with a warning rather than failing startup, so one typo in a list
 * of four cannot take the whole API down — but an empty result is reported loudly by the
 * caller, because it means notifications will be skipped.
 *
 * `variable` names the setting in the warning, so the ADMIN_EMAILS text is exactly what
 * it always was.
 */
function parseEmailList(value: string, variable: string): string[] {
  const seen = new Set<string>();
  const valid: string[] = [];

  for (const entry of value.split(',')) {
    const address = entry.trim();
    if (!address) continue;

    if (!EMAIL_PATTERN.test(address)) {
      console.warn(`[config] ${variable} contains an invalid address and it was ignored: ${address}`);
      continue;
    }

    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push(address);
  }

  return valid;
}

/**
 * Default From address whenever the transport does not own the sender identity.
 *
 * Confirmed against the account: `jmkglobalholdings.com` is a verified DOMAIN identity
 * in ap-south-1 with DKIM SUCCESS, and it carries a custom MAIL FROM domain of
 * `no-reply.jmkglobalholdings.com`. So any address at the domain is a valid sender,
 * this one is DKIM-signed, and its envelope sender aligns with the same domain — which
 * is what SPF and DMARC check. It is a strictly better sender than a gmail.com address
 * authenticated through SMTP, which can never align.
 */
const DEFAULT_FROM_EMAIL = 'no-reply@jmkglobalholdings.com';

/**
 * Gmail is the one supported transport where the authenticated account is also the
 * mailbox mail is sent from. Every other host configured here — Brevo, Mailgun, any
 * SMTP relay — authenticates a service credential that has nothing to do with the
 * From address, and SES does the same by a different mechanism.
 */
const isGmailAccount =
  raw.MAIL_PROVIDER === 'smtp' && raw.SMTP_HOST.trim().toLowerCase() === 'smtp.gmail.com';

const adminEmails = parseEmailList(raw.ADMIN_EMAILS, 'ADMIN_EMAILS');

if (adminEmails.length === 0) {
  console.error(
    '[config] ADMIN_EMAILS is empty or contains no valid address. Enquiries and career ' +
      'applications will still be validated and stored, but no notification will be sent. ' +
      'Set ADMIN_EMAILS in the backend .env file, e.g. ADMIN_EMAILS=info@example.com,hr@example.com',
  );
}

/**
 * These configured recipients were replaced by the single ADMIN_EMAILS list. A
 * deployment still carrying them would otherwise lose notifications with no clue why,
 * so name them explicitly instead of ignoring them in silence.
 *
 * TELECALLING_REPORT_EMAILS used to divert the daily telecalling report away from
 * ADMIN_EMAILS. The report now goes to ADMIN_EMAILS like every other administrative
 * email, so a leftover line must not look as if it still decides anything.
 */
for (const legacy of [
  'ENQUIRY_RECEIVER_EMAIL',
  'CONTACT_EMAIL',
  'CAREERS_EMAIL',
  'TELECALLING_REPORT_EMAILS',
] as const) {
  if ((process.env[legacy] ?? '').trim()) {
    console.error(
      `[config] ${legacy} is no longer used and its value is being ignored. ` +
        'Move the address into ADMIN_EMAILS (comma-separated) and delete this line from .env.',
    );
  }
}

function parseDatabaseUrl(url: string) {
  const parsedUrl = new URL(url);
  return {
    host: parsedUrl.hostname,
    port: parsedUrl.port ? Number(parsedUrl.port) : 3306,
    user: decodeURIComponent(parsedUrl.username),
    password: decodeURIComponent(parsedUrl.password),
    database: parsedUrl.pathname.replace(/^\//, ''),
  };
}

const uploadDirectory = path.isAbsolute(raw.UPLOAD_DIR)
  ? raw.UPLOAD_DIR
  : path.resolve(process.cwd(), raw.UPLOAD_DIR);

const database = raw.DATABASE_URL
  ? parseDatabaseUrl(raw.DATABASE_URL)
  : {
      host: raw.DB_HOST,
      port: raw.DB_PORT,
      user: raw.DB_USER,
      password: raw.DB_PASSWORD,
      database: raw.DB_NAME,
    };

export const config = {
  env: raw.NODE_ENV,
  isProduction,
  isDevelopment: raw.NODE_ENV === 'development',
  port: raw.PORT,
  trustProxy: raw.TRUST_PROXY,
  logLevel: raw.LOG_LEVEL,

  appUrl: raw.APP_URL.replace(/\/+$/, ''),
  apiPublicUrl: raw.API_PUBLIC_URL.replace(/\/+$/, ''),
  corsOrigins: raw.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean),

  database: {
    ...database,
    connectionLimit: raw.DB_CONNECTION_LIMIT,
  },

  smtp: {
    provider: raw.MAIL_PROVIDER,
    region: raw.AWS_REGION,
    host: raw.SMTP_HOST,
    port: raw.SMTP_PORT,
    secure: raw.SMTP_SECURE,
    user: raw.SMTP_USER,
    password: raw.SMTP_PASSWORD,
    fromName: raw.SMTP_FROM_NAME,
    /**
     * The default depends on whether the transport owns the sender.
     *
     * Gmail rewrites the envelope sender to the authenticated account unless the
     * address is a verified alias, so anything other than SMTP_USER fails DMARC at the
     * recipient and lands in spam while still reporting 250 OK. There, falling back to
     * the authenticated account is the only safe default.
     *
     * A relay is the opposite: SES authenticates an identity and Brevo authenticates a
     * service login like b7xxxxxxx@smtp-brevo.com, which is not a mailbox anyone should
     * see. Falling back to SMTP_USER there would put that login in the From of every
     * message, so the dedicated no-reply address is the default instead. Replies are
     * not lost — every template sets a Reply-To that goes somewhere real.
     */
    /**
     * True only when the authenticated account *is* the mailbox being sent from, which
     * is the Gmail case. A relay — Brevo, SES, Mailgun — authenticates a service
     * credential and takes the sender from the message, so the two are unrelated there.
     *
     * This is the distinction that matters, not which provider is selected. It used to
     * be written as `provider === 'ses'`, which quietly assumed every SMTP host was
     * Gmail and became wrong the moment an SMTP relay was introduced.
     */
    senderIsAuthenticatedAccount: isGmailAccount,

    fromEmail:
      raw.SMTP_FROM_EMAIL.trim() ||
      (isGmailAccount ? raw.SMTP_USER || (adminEmails[0] ?? '') : DEFAULT_FROM_EMAIL),
    /**
     * Email is optional in development; the API stays fully functional without it.
     *
     * The two transports need different things to be usable: SMTP needs a username
     * and password, SES needs only a verified From address, because its credentials
     * come from the AWS provider chain rather than from this configuration.
     */
    enabled:
      raw.MAIL_PROVIDER === 'ses'
        ? Boolean(raw.SMTP_FROM_EMAIL.trim() || raw.SMTP_USER || adminEmails[0])
        : Boolean(raw.SMTP_USER && raw.SMTP_PASSWORD),
  },

  storage: {
    driver: raw.STORAGE_DRIVER,
    bucket: raw.S3_BUCKET.trim(),
    prefix: raw.S3_PREFIX.trim(),
    // Shared with SES; one region setting for the whole AWS surface.
    region: raw.AWS_REGION,
  },

  mail: {
    /**
     * Everyone who receives administrative notifications — enquiries, career
     * applications and the daily telecalling report (`telecallingReport.recipients`
     * below is this same list).
     */
    adminRecipients: adminEmails,
  },

  /**
   * The daily telecalling report email.
   *
   * `schedulerEnabled` is per process: it decides whether `server.ts` starts the clock in
   * this process. The database decides whether a given day's report has been sent, so
   * several processes with it on still send once. It is sent to ADMIN_EMAILS.
   */
  hr: {
    schedulerEnabled: raw.HR_SCHEDULER ?? isProduction,
  },

  /** The free-disk-space alarm (`services/diskWatch.ts`). Emails SERVER_ALERT_EMAIL (config/constants.ts). */
  diskWatch: {
    enabled: raw.DISK_WATCH ?? isProduction,
  },

  telecallingReport: {
    schedulerEnabled: raw.TELECALLING_REPORT_SCHEDULER ?? isProduction,
    recipients: adminEmails,
  },

  admin: {
    email: (raw.ADMIN_LOGIN_EMAIL.trim() || raw.ADMIN_EMAIL.trim()).toLowerCase(),
    passwordHash: raw.ADMIN_PASSWORD_HASH,
    jwtSecret: raw.JWT_SECRET || 'development-only-insecure-secret-change-me',
    sessionTtlHours: raw.SESSION_TTL_HOURS,
    cookieSameSite: raw.COOKIE_SAMESITE,
    sessionCookieName: 'jmk_session',
    csrfCookieName: 'jmk_csrf',
  },

  /**
   * Mobile (telecaller app) authentication.
   *
   * Shares JWT_SECRET with the admin session on purpose — one secret to rotate, not
   * two. The two token families are kept apart by their `audience` claim
   * (`jmk-admin` vs `jmk-mobile`), which is verified on every request. Without that
   * check a cookie token lifted from a browser would pass as a Bearer token and skip
   * CSRF protection entirely.
   */
  mobileAuth: {
    accessTtlMinutes: raw.MOBILE_ACCESS_TTL_MINUTES,
    refreshTtlDays: raw.MOBILE_REFRESH_TTL_DAYS,
    loginMax: raw.MOBILE_LOGIN_RATE_LIMIT_MAX,
  },

  recaptcha: {
    secretKey: raw.RECAPTCHA_SECRET_KEY,
    /** Verification is skipped entirely without a secret, so development needs no keys. */
    enabled: raw.RECAPTCHA_SECRET_KEY.trim().length > 0,
    minimumScore: raw.RECAPTCHA_MIN_SCORE,
    failClosed: raw.RECAPTCHA_FAIL_CLOSED,
  },

  /**
   * The opening-range breakout bot. Raw values: `modules/stockbot/stockbot.config.ts`
   * validates them and decides whether the bot can run. Never log this object — it holds
   * the trading account's PIN and TOTP secret.
   */
  stockbot: {
    schedulerEnabled: raw.STOCKBOT_SCHEDULER ?? isProduction,
    emailsEnabled: raw.STOCKBOT_EMAILS ?? false,
    viewToken: raw.STOCKBOT_VIEW_TOKEN.trim(),
    clientId: raw.ANGEL_CLIENT_ID.trim(),
    pin: raw.ANGEL_PIN.trim(),
    totpSecret: raw.ANGEL_TOTP_SECRET,
    apiKey: raw.ANGEL_API_KEY.trim(),
    staticIps: raw.ANGEL_STATIC_IPS,
    preferredExchange: raw.STOCKBOT_PREFERRED_EXCHANGE.trim().toUpperCase(),
    dataDirectory: raw.STOCKBOT_DATA_DIR.trim()
      ? path.resolve(process.cwd(), raw.STOCKBOT_DATA_DIR.trim())
      : path.join(path.dirname(uploadDirectory), 'stockbot'),
  },

  uploads: {
    directory: uploadDirectory,
    maxBytes: Math.round(raw.MAX_UPLOAD_MB * 1024 * 1024),
    maxSizeLabel: `${raw.MAX_UPLOAD_MB} MB`,
    allowedExtensions: ['.pdf', '.doc', '.docx'] as const,
    allowedMimeTypes: [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ] as const,
  },

  rateLimit: {
    /** The anti-guessing window. Shared by login, signup, verification and the forms. */
    windowMs: raw.RATE_LIMIT_WINDOW_MINUTES * 60 * 1000,
    /** The API-wide capacity guard's own window, independent of the one above. */
    globalWindowMs: raw.GLOBAL_RATE_LIMIT_WINDOW_SECONDS * 1000,
    max: raw.RATE_LIMIT_MAX_REQUESTS,
    signupMax: raw.SIGNUP_RATE_LIMIT_MAX,
    formMax: raw.FORM_RATE_LIMIT_MAX,
    loginMax: raw.LOGIN_RATE_LIMIT_MAX,
    passwordResetMax: raw.PASSWORD_RESET_RATE_LIMIT_MAX,
  },
} as const;

export type AppConfig = typeof config;
