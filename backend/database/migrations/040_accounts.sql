-- =============================================================================
-- 040 — One account per person
--
-- Until now one human could hold up to three separate sign-ins with separate
-- passwords: `admin_users` (the website), `telecaller_users` (the telecaller app)
-- and `hr_users` (the HR app). The unified-platform spec (docs/unified-platform.md)
-- makes it ONE account per person, with an email and a password, used by every
-- application that person may open.
--
-- `accounts` is that account. The three existing tables become application
-- PROFILES linked to it by `account_id`. They keep their ids, employee codes and
-- every foreign key that points at them, so no historical row moves.
--
-- The profiles' own `email` and `password_hash` columns stay. They cannot be
-- dropped here (the production user has no DROP), and keeping them equal to the
-- account's is what lets older code and older app builds keep working while the
-- account is the source of truth. Every password write goes through the account
-- and copies the hash onto each linked profile.
--
-- `status` and `session_version` are for application access (phase 2):
-- disabling an account and ending its open sessions everywhere.
--
-- Data moves in 041. This file is schema only, because DDL commits on its own and
-- the merge must run as one transaction.
-- =============================================================================

CREATE TABLE IF NOT EXISTS accounts (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  email               VARCHAR(190)    NOT NULL,
  name                VARCHAR(120)    NOT NULL,
  password_hash       VARCHAR(255)    NOT NULL,
  email_verified_at   DATETIME        NULL,
  status              ENUM('active','disabled') NOT NULL DEFAULT 'active',
  session_version     INT UNSIGNED    NOT NULL DEFAULT 1,

  -- When the current password became this account's password. For an account made
  -- by the merge it is the time its winning profile was last used, which is what
  -- "the most recently used password wins" compares against.
  password_changed_at DATETIME        NOT NULL,
  last_login_at       DATETIME        NULL,
  created_at          TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  UNIQUE KEY uq_accounts_email (email)
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci;

-- One profile per application per account, hence UNIQUE.
ALTER TABLE admin_users
  ADD COLUMN account_id BIGINT UNSIGNED NULL AFTER id,
  ADD UNIQUE KEY uq_admin_users_account (account_id),
  ADD CONSTRAINT fk_admin_users_account FOREIGN KEY (account_id) REFERENCES accounts (id);

ALTER TABLE telecaller_users
  ADD COLUMN account_id BIGINT UNSIGNED NULL AFTER id,
  ADD UNIQUE KEY uq_telecaller_users_account (account_id),
  ADD CONSTRAINT fk_telecaller_users_account FOREIGN KEY (account_id) REFERENCES accounts (id);

ALTER TABLE hr_users
  ADD COLUMN account_id BIGINT UNSIGNED NULL AFTER id,
  ADD UNIQUE KEY uq_hr_users_account (account_id),
  ADD CONSTRAINT fk_hr_users_account FOREIGN KEY (account_id) REFERENCES accounts (id);
