import rateLimit, { type Options } from 'express-rate-limit';
import { config } from '../config/env';
import { logger } from '../utils/logger';

/**
 * IP-based rate limiting.
 *
 * The public form endpoints get a much tighter budget than general traffic — they are
 * the endpoints that write to the database and send email.
 */

function build(options: {
  windowMs: number;
  max: number;
  message: string;
  name: string;
  /**
   * Overrides the default IP key.
   *
   * Needed because IP is the wrong identity for some endpoints: an office of telecallers
   * behind one address would share a counter, so one person exhausting it would lock out
   * their colleagues.
   */
  keyBy?: (request: Parameters<NonNullable<Options['keyGenerator']>>[0]) => string;
  /** Count only refused requests (a 4xx or 5xx): for sign-in, where guessing is what is bounded. */
  failuresOnly?: boolean;
}): ReturnType<typeof rateLimit> {
  const handler: Options['handler'] = (request, response) => {
    logger.warn('Rate limit exceeded', {
      limiter: options.name,
      ip: request.ip,
      path: request.originalUrl,
    });
    response.status(429).json({
      success: false,
      code: 'rate_limited',
      message: options.message,
    });
  };

  return rateLimit({
    windowMs: options.windowMs,
    max: options.max,
    standardHeaders: true,
    legacyHeaders: false,
    handler,
    ...(options.keyBy ? { keyGenerator: options.keyBy } : {}),
    ...(options.failuresOnly ? { skipSuccessfulRequests: true } : {}),
  });
}

/**
 * Baseline limit applied to the whole API: 120 requests a minute, per IP.
 *
 * Its window is `globalWindowMs`, NOT the `windowMs` every other limiter in this file
 * uses. That separation is the point. The limiters below are there to make guessing
 * expensive, so they want a long window and a small count. This one is a capacity guard,
 * so it wants a short window and a large count — and while the two shared a window, one
 * of them was always configured wrong. It was the wrong one: at 100 per fifteen minutes
 * the API-wide guard was stricter than every endpoint-specific limiter it sits in front
 * of, including `mobileSyncLimiter` at 240 a minute, which it made unreachable.
 */
export const globalLimiter = build({
  name: 'global',
  windowMs: config.rateLimit.globalWindowMs,
  max: config.rateLimit.max,
  message: 'Too many requests. Please wait a few minutes and try again.',
});

/**
 * Public enquiry submissions. Separate instances mean separate counters, so a visitor
 * who sends an enquiry is not blocked from also submitting a job application.
 */
export const enquiryLimiter = build({
  name: 'enquiries',
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.formMax,
  message:
    'You have submitted several times in a short period. Please wait a few minutes before sending another message.',
});

/** Career application submissions. */
export const applicationLimiter = build({
  name: 'applications',
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.formMax,
  message:
    'You have submitted several applications in a short period. Please wait a few minutes before trying again.',
});

/**
 * Website sign-in, to blunt credential stuffing.
 *
 * FAILED ATTEMPTS ONLY, since phase 7 opened the website to every account: a whole office
 * signing in to HR self-service from one address would otherwise use up the window by
 * mid-morning. Guessing is what this bounds, and a guess is a failure.
 */
export const loginLimiter = build({
  name: 'login',
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.loginMax,
  message: 'Too many sign-in attempts. Please wait before trying again.',
  failuresOnly: true,
});

/**
 * Mobile employee sign-in. A separate counter from the admin limiter, because a whole
 * office of telecallers can share one office IP — putting them on the admin budget
 * would lock out the morning shift.
 */
export const mobileLoginLimiter = build({
  name: 'mobile-login',
  windowMs: config.rateLimit.windowMs,
  max: config.mobileAuth.loginMax,
  message: 'Too many sign-in attempts. Please wait before trying again.',
});

/**
 * Self-registration.
 *
 * Much tighter than sign-in. This endpoint is unauthenticated, reachable by anyone who
 * has the APK — which is being handed around on WhatsApp — and every call writes a row
 * and burns a bcrypt hash at cost 12 (~250ms of CPU). Left ungoverned it is both a
 * table-flooding vector and a cheap way to saturate the process.
 *
 * Five per window, not three. Three was the first choice and it is too tight: a
 * rejected attempt counts, so someone who mistypes their email, then trips the
 * twelve-character password rule twice, is locked out before submitting anything valid.
 * The e2e suite hit exactly that. Five still bounds the abuse this is here to stop —
 * every call writes a row and burns a ~250ms bcrypt hash — while tolerating a real
 * person getting the form wrong.
 *
 * The counter is separate from the sign-in limiter so a failed registration cannot lock
 * a colleague out of signing in from the same office IP.
 */
export const signupLimiter = build({
  name: 'mobile-signup',
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.signupMax,
  message:
    'Too many registration attempts from this network. Please wait a few minutes, or ask your administrator to create the account for you.',
});

/**
 * Email verification: submitting a code, and asking for a new one.
 *
 * Separate from the signup limiter because the two are used at different moments by the
 * same person — someone who has just registered will immediately submit a code, and
 * sharing a counter would make a mistyped digit eat their remaining registration
 * attempts.
 *
 * Twenty per window, per IP, and it is the outer bound rather than the real defence.
 * The defences that matter are per ACCOUNT and cannot be escaped by changing address: a
 * code dies after five wrong guesses, expires in ten minutes, and re-issuing has a
 * sixty-second cooldown. This limit exists only so one network cannot grind through
 * codes for many accounts at once.
 *
 * Twenty rather than ten because these telecallers share an office connection and are
 * onboarded together. At ten, one person mistyping a digit could exhaust the window for
 * colleagues signing up beside them — and the failure would look like the app being
 * broken, not like a rate limit, because the message arrives on a code screen they were
 * told to use.
 */
export const emailVerificationLimiter = build({
  name: 'mobile-email-verification',
  windowMs: config.rateLimit.windowMs,
  max: 20,
  message:
    'Too many verification attempts from this network. Please wait a few minutes and try again.',
});

/**
 * Refresh-token exchange. Generous: a phone coming back onto the network drains a queue
 * of pending mutations and may legitimately refresh more than once. Limited at all only
 * so a stolen refresh token cannot be used to hammer the endpoint.
 */
export const refreshLimiter = build({
  name: 'mobile-refresh',
  windowMs: 5 * 60 * 1000,
  max: 60,
  message: 'Too many refresh attempts. Please wait a moment.',
});

/**
 * Self-service password change.
 *
 * This endpoint verifies the caller's CURRENT password, so without a limit it is a
 * password-guessing oracle for anyone holding an unlocked handset — and a success mints a
 * fresh 60-day refresh row.
 *
 * Keyed on the authenticated employee rather than the IP: a whole floor of telecallers
 * shares one office address, and an IP key would let one person's attempts lock out
 * everyone else's legitimate password change.
 */
export const changePasswordLimiter = build({
  name: 'mobile-change-password',
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyBy: (request) =>
    request.actor ? `actor:${request.actor.id}` : `ip:${request.ip ?? 'unknown'}`,
  message: 'Too many password change attempts. Please wait before trying again.',
});

/* -------------------------------------------------------------------------- */
/* HR app                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The HR app gets its OWN counters, not a share of the telecalling ones.
 *
 * The limiters above are keyed by IP, and the two workforces sit behind the same office
 * address. Reusing them would mean a morning of HR registrations exhausted the budget
 * the telecalling app needs to sign its floor in — which is precisely the cross-app
 * interference the separate account tables in migration 017 exist to prevent, arriving
 * through the rate limiter instead of the database.
 *
 * Separate instances mean separate counters even where the numbers happen to match.
 */
export const hrLoginLimiter = build({
  name: 'hr-login',
  windowMs: config.rateLimit.windowMs,
  max: config.mobileAuth.loginMax,
  message: 'Too many sign-in attempts. Please wait before trying again.',
});

export const hrSignupLimiter = build({
  name: 'hr-signup',
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.signupMax,
  message:
    'Too many registration attempts from this network. Please wait a few minutes, or ask your administrator to create the account for you.',
});

/**
 * Forgotten passwords, for every JMK app (`/api/auth/password/*`). Asking for a code
 * sends an email, and entering one is a guess at a credential, so each is limited per
 * network on its own counter; the code itself also dies after five wrong guesses.
 */
export const passwordResetRequestLimiter = build({
  name: 'password-reset-request',
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.passwordResetMax,
  message: 'Too many password reset requests from this network. Please wait a few minutes and try again.',
});

export const passwordResetLimiter = build({
  name: 'password-reset',
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.passwordResetMax,
  message: 'Too many attempts from this network. Please wait a few minutes and try again.',
});

export const hrEmailVerificationLimiter = build({
  name: 'hr-email-verification',
  windowMs: config.rateLimit.windowMs,
  max: 20,
  message:
    'Too many verification attempts from this network. Please wait a few minutes and try again.',
});

export const hrRefreshLimiter = build({
  name: 'hr-refresh',
  windowMs: 5 * 60 * 1000,
  max: 60,
  message: 'Too many refresh attempts. Please wait a moment.',
});

/**
 * Keyed on the authenticated HR employee, for the same reason as its telecalling twin:
 * an IP key would let one person's attempts lock out a whole office.
 *
 * `hrActor`, not `actor` — the two are different identity slots over different id
 * spaces, and keying on the wrong one would silently merge the two apps' counters.
 */
export const hrChangePasswordLimiter = build({
  name: 'hr-change-password',
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyBy: (request) =>
    request.hrActor ? `hr:${request.hrActor.id}` : `ip:${request.ip ?? 'unknown'}`,
  message: 'Too many password change attempts. Please wait before trying again.',
});

/**
 * Mobile write endpoints — call logs, notes, status changes.
 *
 * The offline queue can drain dozens of mutations in a burst when a telecaller walks
 * back into signal, so this has to be wide enough for a genuine day's backlog. It
 * exists to stop a runaway retry loop, not to pace normal use.
 */
export const mobileSyncLimiter = build({
  name: 'mobile-sync',
  windowMs: 60 * 1000,
  max: 240,
  message: 'Too many updates at once. They will be retried automatically.',
});

/**
 * How many spreadsheets one person may have checked per window. `LEAD_IMPORT_RATE_LIMIT_MAX`
 * overrides the default of 30; anything that is not a positive whole number falls back to
 * it rather than switching the limit off.
 *
 * Read from the environment here rather than through `config/env.ts` so the import feature
 * stays within its own files.
 */
function leadImportMax(): number {
  const configured = Number(process.env.LEAD_IMPORT_RATE_LIMIT_MAX);
  return Number.isInteger(configured) && configured > 0 ? configured : 30;
}

/**
 * Lead import previews — the multipart upload that parses a spreadsheet.
 *
 * Each one buffers up to 5 MB and spends real CPU in a parse worker, so it gets its own
 * budget: thirty files per ten minutes, which a manager fixing and re-checking a file
 * will not reach. Keyed on the authenticated employee, like the password-change limiter,
 * so one person's retries cannot lock out a colleague behind the same office address.
 * The commit batches are not counted here: they are small JSON requests the import
 * screen sends in a loop.
 */
export const leadImportLimiter = build({
  name: 'lead-import',
  windowMs: 10 * 60 * 1000,
  max: leadImportMax(),
  keyBy: (request) =>
    request.actor ? `actor:${request.actor.id}` : `ip:${request.ip ?? 'unknown'}`,
  message: 'Too many files checked. Please wait a few minutes.',
});
