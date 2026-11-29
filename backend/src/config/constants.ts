/**
 * Fixed values that are deliberately NOT configuration.
 *
 * Everything an operator may change lives in `.env` (see `env.ts`). What is here is decided
 * by the people who build and run the system, and changes only with a commit.
 */

/**
 * Who hears about the SERVER itself — the free-disk-space alarm (`services/diskWatch.ts`).
 *
 * The developer who builds and runs the server — also the root administrator's account —
 * not ADMIN_EMAILS: these alerts are about the machine, not the business, and only the
 * person who can log in and fix it should get them. Fixed here rather than in `.env` at the
 * developer's request (25 Nov 2026), so a server whose `.env` is wrong or missing still
 * reports that its disk is filling.
 */
export const SERVER_ALERT_EMAIL = 'bibin.11200@gmail.com';
