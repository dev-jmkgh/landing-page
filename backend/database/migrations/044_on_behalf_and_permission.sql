-- =============================================================================
-- 044 — Requests made on an employee's behalf, and Permission (a few hours off)
--
-- Phase 4 of the unified platform (docs/unified-platform.md).
--
-- 1. WHO MADE IT. HR or an administrator can now raise leave, work from home, field
--    work, an attendance correction or an HR request FOR an employee. The employee
--    stays the owner (`user_id`); these columns record who actually filled it in, so
--    every screen can say "added by HR" and the audit log can name them. Every row
--    written before this migration was the employee's own: `self`.
--
-- 2. PERMISSION. A few hours off within a working day (10:00 to 12:00, say) — less than
--    a half day, and not leave: the day stays a working day. HR sets how many hours a
--    month each employee may take (`permission_minutes_per_month`, 4 hours to start).
--    HR decides each request on the website, as it decides leave. An approved
--    permission's minutes count as worked when the day is judged, so the hours away
--    never turn the day into a half day or an absence.
-- =============================================================================

ALTER TABLE hr_leave_requests
  ADD COLUMN created_via ENUM('self','on_behalf') NOT NULL DEFAULT 'self',
  ADD COLUMN created_by_account_id BIGINT UNSIGNED NULL,
  ADD COLUMN created_by_name VARCHAR(120) NULL;

ALTER TABLE hr_regularisations
  ADD COLUMN created_via ENUM('self','on_behalf') NOT NULL DEFAULT 'self',
  ADD COLUMN created_by_account_id BIGINT UNSIGNED NULL,
  ADD COLUMN created_by_name VARCHAR(120) NULL;

ALTER TABLE hr_requests
  ADD COLUMN created_via ENUM('self','on_behalf') NOT NULL DEFAULT 'self',
  ADD COLUMN created_by_account_id BIGINT UNSIGNED NULL,
  ADD COLUMN created_by_name VARCHAR(120) NULL;

CREATE TABLE IF NOT EXISTS hr_permission_requests (
  id                    BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id               BIGINT UNSIGNED NOT NULL,
  work_date             DATE            NOT NULL,
  -- The company's wall clock on `work_date`.
  start_time            TIME            NOT NULL,
  end_time              TIME            NOT NULL,
  minutes               SMALLINT UNSIGNED NOT NULL,
  reason                VARCHAR(500)    NOT NULL,
  status                ENUM('pending','approved','rejected','cancelled') NOT NULL DEFAULT 'pending',
  -- A retry of the same submission from the phone returns the first one.
  client_key            VARCHAR(64)     NULL,

  -- Who decided, by name: an audit record outlives the account of whoever made it.
  reviewer_type         ENUM('admin','manager') NULL,
  reviewed_by           BIGINT UNSIGNED NULL,
  reviewer_name         VARCHAR(120)    NULL,
  reviewed_at           DATETIME        NULL,
  review_note           VARCHAR(500)    NULL,
  cancelled_at          DATETIME        NULL,

  created_via           ENUM('self','on_behalf') NOT NULL DEFAULT 'self',
  created_by_account_id BIGINT UNSIGNED NULL,
  created_by_name       VARCHAR(120)    NULL,
  created_at            TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  UNIQUE KEY uq_hr_permission_requests_client_key (user_id, client_key),
  KEY idx_hr_permission_requests_user_date (user_id, work_date),
  KEY idx_hr_permission_requests_queue (status, created_at),
  CONSTRAINT fk_hr_permission_requests_user FOREIGN KEY (user_id) REFERENCES hr_users (id)
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci;

INSERT INTO hr_settings (setting_key, setting_value)
VALUES ('permission_minutes_per_month', '240')
ON DUPLICATE KEY UPDATE setting_key = setting_key;
