-- =============================================================================
-- 041 — Merge every sign-in into one account per email
--
-- Every row of admin_users, telecaller_users and hr_users not yet linked to an
-- account is gathered by email (trimmed, lower-cased). Each email becomes ONE
-- account, and every profile with that email is linked to it.
--
-- SAME EMAIL, DIFFERENT PASSWORDS: the password of the app the person signed in
-- to most recently wins (the user's decision, 2026-11-23). A profile that has
-- never been signed in to cannot beat one that has, however new it is; between
-- profiles that were never used, the newest wins. The account takes the winning
-- profile's password and name, the other profiles are given the same password
-- hash, and which profiles were merged is written to the audit log.
--
-- The ranking is carried in one DATETIME so ON DUPLICATE KEY UPDATE can compare
-- it: the last sign-in, or for a never-used profile its creation moved back 200
-- years, which puts every never-used profile behind every used one. The last
-- statement moves those dates forward again, so `password_changed_at` ends as a
-- real time.
--
-- Safe to run again: only unlinked profiles are read, and a second run finds
-- none. The same rule runs in code (account.service `resolveAccount`) for any
-- profile row that appears later without an account.
--
-- Written for MySQL 5.7 as well as 8: no window functions, and the UNION is
-- wrapped in a derived table so ON DUPLICATE KEY UPDATE may read its columns.
-- No semicolons inside statements: the runner splits on them.
-- =============================================================================

INSERT INTO accounts
  (email, name, password_hash, email_verified_at, status, password_changed_at, last_login_at)
SELECT c.email, c.name, c.password_hash, c.email_verified_at, 'active', c.ranked_at, c.last_login_at
  FROM (
        SELECT LOWER(TRIM(email)) AS email, name, password_hash, email_verified_at,
               IF(last_login_at IS NULL, created_at - INTERVAL 200 YEAR, last_login_at) AS ranked_at,
               last_login_at
          FROM hr_users
         WHERE account_id IS NULL
        UNION ALL
        SELECT LOWER(TRIM(email)), name, password_hash, email_verified_at,
               IF(last_login_at IS NULL, created_at - INTERVAL 200 YEAR, last_login_at),
               last_login_at
          FROM telecaller_users
         WHERE account_id IS NULL
        UNION ALL
        SELECT LOWER(TRIM(email)), COALESCE(NULLIF(TRIM(name), ''), SUBSTRING_INDEX(email, '@', 1)),
               password_hash, created_at,
               IF(last_login_at IS NULL, created_at - INTERVAL 200 YEAR, last_login_at),
               last_login_at
          FROM admin_users
         WHERE account_id IS NULL
       ) AS c
 ORDER BY c.ranked_at, c.email
ON DUPLICATE KEY UPDATE
  -- Assignments run left to right, so password_changed_at is compared before it is
  -- moved forward on the last line.
  name = IF(c.ranked_at >= accounts.password_changed_at, c.name, accounts.name),
  password_hash = IF(c.ranked_at >= accounts.password_changed_at, c.password_hash, accounts.password_hash),
  email_verified_at = CASE
      WHEN accounts.email_verified_at IS NULL THEN c.email_verified_at
      WHEN c.email_verified_at IS NULL THEN accounts.email_verified_at
      ELSE LEAST(accounts.email_verified_at, c.email_verified_at) END,
  last_login_at = CASE
      WHEN accounts.last_login_at IS NULL THEN c.last_login_at
      WHEN c.last_login_at IS NULL THEN accounts.last_login_at
      ELSE GREATEST(accounts.last_login_at, c.last_login_at) END,
  password_changed_at = GREATEST(accounts.password_changed_at, c.ranked_at);

-- Never-used winners carry their creation moved back 200 years: put it back.
UPDATE accounts
   SET password_changed_at = password_changed_at + INTERVAL 200 YEAR
 WHERE password_changed_at < '1900-01-01';

UPDATE hr_users u
  JOIN accounts a ON a.email = LOWER(TRIM(u.email))
   SET u.account_id = a.id
 WHERE u.account_id IS NULL;

UPDATE telecaller_users u
  JOIN accounts a ON a.email = LOWER(TRIM(u.email))
   SET u.account_id = a.id
 WHERE u.account_id IS NULL;

UPDATE admin_users u
  JOIN accounts a ON a.email = LOWER(TRIM(u.email))
   SET u.account_id = a.id
 WHERE u.account_id IS NULL;

-- One password everywhere: every linked profile carries its account's hash.
UPDATE hr_users u
  JOIN accounts a ON a.id = u.account_id
   SET u.password_hash = a.password_hash
 WHERE u.password_hash <> a.password_hash;

UPDATE telecaller_users u
  JOIN accounts a ON a.id = u.account_id
   SET u.password_hash = a.password_hash
 WHERE u.password_hash <> a.password_hash;

UPDATE admin_users u
  JOIN accounts a ON a.id = u.account_id
   SET u.password_hash = a.password_hash
 WHERE u.password_hash <> a.password_hash;

-- Which sign-ins became one account, for anyone asking later why a password changed.
INSERT INTO audit_logs (actor_type, action, entity_type, entity_id, summary, meta)
SELECT 'system', 'account_merged', 'account', a.id,
       LEFT(CONCAT('Merged ', m.profiles, ' sign-ins for ', a.email, ' into one account'), 255),
       JSON_OBJECT('admin', m.admin_id, 'telecalling', m.telecaller_id, 'hr', m.hr_id)
  FROM accounts a
  JOIN (
        SELECT x.account_id,
               COUNT(*) AS profiles,
               MAX(CASE WHEN x.source = 'admin' THEN x.id END) AS admin_id,
               MAX(CASE WHEN x.source = 'telecalling' THEN x.id END) AS telecaller_id,
               MAX(CASE WHEN x.source = 'hr' THEN x.id END) AS hr_id
          FROM (
                SELECT account_id, id, 'admin' AS source FROM admin_users WHERE account_id IS NOT NULL
                UNION ALL
                SELECT account_id, id, 'telecalling' FROM telecaller_users WHERE account_id IS NOT NULL
                UNION ALL
                SELECT account_id, id, 'hr' FROM hr_users WHERE account_id IS NOT NULL
               ) AS x
         GROUP BY x.account_id
        HAVING COUNT(*) > 1
       ) AS m ON m.account_id = a.id
 WHERE NOT EXISTS (
        SELECT 1 FROM audit_logs l
         WHERE l.action = 'account_merged' AND l.entity_type = 'account' AND l.entity_id = a.id
       );
