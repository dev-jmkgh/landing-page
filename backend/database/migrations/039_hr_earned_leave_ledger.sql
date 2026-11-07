-- =============================================================================
-- 039 — Earned Leave as a ledger
--
-- The client's leave rules (2026-11-07):
--   - one leave with a balance, Earned Leave;
--   - no credit during probation or the notice period; credit starts once confirmed;
--   - 1 day for each calendar month worked with no loss of pay, credited by the
--     scheduler on the 1st of the next month;
--   - the balance is the admin's to see (never the employee's), and the admin may
--     modify a request, approve it in part, or reject it. Days approved beyond the
--     balance are unpaid (loss of pay).
--
-- 1. CONFIRMATION AND NOTICE DATES. `employment_status` says where somebody is now;
--    a month's credit needs to know where they were THEN. `confirmed_on` is the day
--    probation ended, `notice_from` the first day of the notice period. A confirmed
--    employee with no `confirmed_on` (everybody confirmed before this migration)
--    counts as confirmed.
--
-- 2. THE LEDGER. Unlike the quota types, whose balance is derived from requests,
--    Earned Leave is a running account: credits from the scheduler, debits for the
--    paid days of approved leave, reversals when approved leave is cancelled, and the
--    admin's adjustments (opening balances, corrections). The balance is the sum.
--      - `credit_claim` holds the month while the entry is a monthly credit, NULL
--        otherwise, and a UNIQUE key on it means a month is credited once however
--        often the scheduler runs (the same technique as 038's comp_off_claim).
--      - one debit and one reversal per request, at most.
--
-- 3. PARTIAL APPROVAL. An approved request records how many of its days were paid
--    from the balance and how many were unpaid, and — when the admin changed the
--    dates on approval — what the employee originally asked for. The paid days come
--    first: `unpaid_from` is the first working day of the request that is loss of pay,
--    and the calendar (so payroll) treats that day and every later one in the request
--    as unpaid leave.
--
-- 4. THE TYPES. Earned Leave is marked `monthly_accrual` (no annual quota, whole days
--    only). Casual, Sick and Unpaid leave are switched off; requests already made
--    against them keep their type. Work from home, field work and compensatory leave
--    stay as they are.
-- =============================================================================

ALTER TABLE hr_users
  ADD COLUMN confirmed_on DATE NULL AFTER employment_status,
  ADD COLUMN notice_from  DATE NULL AFTER confirmed_on;

ALTER TABLE hr_leave_types
  ADD COLUMN monthly_accrual TINYINT(1) NOT NULL DEFAULT 0 AFTER is_comp_off;

ALTER TABLE hr_leave_requests
  ADD COLUMN paid_days            DECIMAL(4,1) NULL AFTER days,
  ADD COLUMN unpaid_days          DECIMAL(4,1) NULL AFTER paid_days,
  ADD COLUMN unpaid_from          DATE NULL AFTER unpaid_days,
  ADD COLUMN requested_start_date DATE NULL AFTER unpaid_from,
  ADD COLUMN requested_end_date   DATE NULL AFTER requested_start_date,
  ADD COLUMN requested_half_day   ENUM('none','first_half','second_half') NULL AFTER requested_end_date,
  ADD COLUMN requested_days       DECIMAL(4,1) NULL AFTER requested_half_day;

CREATE TABLE IF NOT EXISTS hr_leave_ledger (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id          BIGINT UNSIGNED NOT NULL,
  leave_type_id    BIGINT UNSIGNED NOT NULL,
  -- The day the entry takes effect: the 1st for a monthly credit, the approval or
  -- cancellation day for a debit or reversal, the admin's chosen day for an adjustment.
  entry_date       DATE            NOT NULL,
  entry_kind       ENUM('credit','debit','reversal','adjustment') NOT NULL,
  -- Signed: + adds to the balance, - takes from it.
  days             DECIMAL(5,1)    NOT NULL,
  -- Monthly credits: the month earned, YYYY-MM.
  period           CHAR(7)         NULL,
  leave_request_id BIGINT UNSIGNED NULL,
  note             VARCHAR(255)    NULL,
  created_by_name  VARCHAR(120)    NULL,
  created_at       TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  credit_claim     CHAR(7) GENERATED ALWAYS AS (IF(entry_kind = 'credit', period, NULL)) STORED,

  PRIMARY KEY (id),
  UNIQUE KEY uq_hr_leave_ledger_credit (user_id, leave_type_id, credit_claim),
  UNIQUE KEY uq_hr_leave_ledger_request (leave_request_id, entry_kind),
  KEY idx_hr_leave_ledger_account (user_id, leave_type_id, entry_date, id),
  CONSTRAINT fk_hr_leave_ledger_user FOREIGN KEY (user_id) REFERENCES hr_users (id) ON DELETE CASCADE,
  CONSTRAINT fk_hr_leave_ledger_type FOREIGN KEY (leave_type_id) REFERENCES hr_leave_types (id) ON DELETE RESTRICT,
  CONSTRAINT fk_hr_leave_ledger_request FOREIGN KEY (leave_request_id) REFERENCES hr_leave_requests (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

-- One row per month the scheduler has credited, so it runs once a month and a month
-- missed while the server was down is caught up on the next tick.
CREATE TABLE IF NOT EXISTS hr_leave_credit_runs (
  period   CHAR(7)      NOT NULL,
  ran_at   DATETIME     NOT NULL,
  credited INT UNSIGNED NOT NULL DEFAULT 0,
  skipped  INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (period)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

-- Credits start with the month this migration runs in (credited on the 1st of the next).
-- The month before is marked as already run, so switching this on does not reach back and
-- credit a month nobody was told counted. Opening balances are the admin's adjustments.
-- Company time (IST), the calendar the months are counted in.
INSERT INTO hr_leave_credit_runs (period, ran_at, credited, skipped)
SELECT DATE_FORMAT(DATE_SUB(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30'), INTERVAL 1 MONTH), '%Y-%m'),
       UTC_TIMESTAMP(), 0, 0
 WHERE NOT EXISTS (SELECT 1 FROM hr_leave_credit_runs);

-- Earned Leave, if a database somehow has none.
INSERT INTO hr_leave_types (name, code, kind, is_comp_off, monthly_accrual, is_paid, annual_quota, allow_half_day, sort_order)
SELECT 'Earned leave', 'EL', 'leave', 0, 1, 1, NULL, 0, 30
 WHERE NOT EXISTS (SELECT 1 FROM hr_leave_types WHERE code = 'EL' OR name = 'Earned leave');

UPDATE hr_leave_types
   SET monthly_accrual = 1, kind = 'leave', is_paid = 1, annual_quota = NULL, allow_half_day = 0, is_active = 1
 WHERE code = 'EL' OR name = 'Earned leave';

UPDATE hr_leave_types SET is_active = 0 WHERE code IN ('CL', 'SL', 'LWP');
