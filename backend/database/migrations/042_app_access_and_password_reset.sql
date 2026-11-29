-- =============================================================================
-- 042 — Application access, and forgotten passwords
--
-- Phase 2 of the unified platform (docs/unified-platform.md).
--
-- 1. APPLICATIONS. The products a JMK account can open: HR Management (the HR app
--    and the HR pages of the website), Telecalling (the telecaller app and its
--    pages), and Website enquiries. `web_path` is where each opens on the website,
--    for the app switcher. A new product is a new row, not a new design.
--
-- 2. ACCESS. Whether an account may open an application is independent of its
--    role. With no row here, access follows the account's profiles, which is
--    exactly who could use each application before this migration:
--      telecalling — has a telecalling profile;
--      hrm         — has an HR profile, or a telecalling admin, manager or
--                    supervisor (they run the HR pages of the website today);
--      enquiries   — has a website (admin_users) profile.
--    A row is an administrator's explicit decision, on or off, and wins. So
--    nobody gains or loses access on the day this ships.
--
-- 3. FORGOTTEN PASSWORDS. One six-digit code per request, emailed, stored only as
--    a SHA-256 (the same design as the sign-up codes, migration 011): ten minutes,
--    five guesses, a new request kills the old code.
-- =============================================================================

CREATE TABLE IF NOT EXISTS applications (
  id          SMALLINT UNSIGNED NOT NULL AUTO_INCREMENT,
  code        VARCHAR(40)       NOT NULL,
  name        VARCHAR(80)       NOT NULL,
  description VARCHAR(255)      NULL,
  web_path    VARCHAR(190)      NULL,
  icon        VARCHAR(40)       NULL,
  sort_order  SMALLINT          NOT NULL DEFAULT 0,
  is_active   TINYINT(1)        NOT NULL DEFAULT 1,
  created_at  TIMESTAMP         NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMP         NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  UNIQUE KEY uq_applications_code (code)
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci;

INSERT INTO applications (code, name, description, web_path, icon, sort_order)
VALUES
  ('hrm', 'HR Management', 'Employees, attendance, leave and payroll', '/admin/hr/', 'award', 10),
  ('telecalling', 'Telecalling', 'Leads, calls and follow-ups', '/admin/telecalling/', 'phone', 20),
  ('enquiries', 'Website enquiries', 'Enquiries and job applications from the website', '/admin/enquiries/', 'inbox', 30)
ON DUPLICATE KEY UPDATE code = code;

CREATE TABLE IF NOT EXISTS account_app_access (
  id              BIGINT UNSIGNED   NOT NULL AUTO_INCREMENT,
  account_id      BIGINT UNSIGNED   NOT NULL,
  application_id  SMALLINT UNSIGNED NOT NULL,
  is_enabled      TINYINT(1)        NOT NULL,
  -- Who decided, by name: a decision is an audit record and must outlive the account
  -- of whoever made it.
  changed_by_name VARCHAR(120)      NULL,
  changed_at      DATETIME          NOT NULL,

  PRIMARY KEY (id),
  UNIQUE KEY uq_account_app_access (account_id, application_id),
  KEY idx_account_app_access_app (application_id, is_enabled),
  CONSTRAINT fk_account_app_access_account FOREIGN KEY (account_id) REFERENCES accounts (id),
  CONSTRAINT fk_account_app_access_application FOREIGN KEY (application_id) REFERENCES applications (id)
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS account_password_resets (
  id           BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  account_id   BIGINT UNSIGNED  NOT NULL,
  code_hash    CHAR(64)         NOT NULL,
  attempts     TINYINT UNSIGNED NOT NULL DEFAULT 0,
  expires_at   DATETIME         NOT NULL,
  consumed_at  DATETIME         NULL,
  requested_ip VARCHAR(45)      NULL,
  created_at   TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  KEY idx_account_password_resets_account (account_id, id),
  CONSTRAINT fk_account_password_resets_account FOREIGN KEY (account_id) REFERENCES accounts (id)
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci;
