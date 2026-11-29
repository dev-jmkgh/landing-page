-- =============================================================================
-- 046 — Request types: HR defines its own kinds of request
--
-- Until now an HR request was one of a fixed list of categories (a letter, payroll,
-- IT…), a subject and some text, answered by HR. HR can now make its own kinds — a
-- salary advance, a laptop, travel — each with:
--
--   * a short form of its own (an amount, a date, a choice…), answered by the employee
--     and kept on the request as it was asked;
--   * optionally, APPROVAL STEPS before anything else happens. Such a request starts
--     `pending` and goes through an approval workflow (migration 045) like leave: the
--     workflow type is `request:<type id>`, so each kind has its own workflows, built on
--     HR → Workflows with the same builder;
--   * what approval means: HR then handles it (`open`, into HR's queue), or nothing more
--     is needed (`approved`, done).
--
-- The old categories become the BUILT-IN types (`is_system`), so the app's existing
-- category picker keeps working and every request has a type. HR can rename them,
-- switch them off, or give them approval steps too; they cannot be deleted.
--
-- New statuses on hr_requests: `pending` (waiting for approval) and `approved`
-- (approved, nothing more to do). Every existing row keeps its status.
-- =============================================================================

CREATE TABLE IF NOT EXISTS hr_request_types (
  id               INT UNSIGNED    NOT NULL AUTO_INCREMENT,
  -- Built-in: the old category's name ('letter'…). Custom: 'custom_<slug>'.
  code             VARCHAR(60)     NOT NULL,
  name             VARCHAR(120)    NOT NULL,
  description      VARCHAR(300)    NULL,
  -- The category its requests are filed under, for the lists' filter and the old app.
  category         ENUM('profile_update','letter','payroll','attendance','leave','it','other')
                   NOT NULL DEFAULT 'other',
  is_system        TINYINT(1)      NOT NULL DEFAULT 0,
  -- The form: [{ key, label, kind, required, options?, hint? }]. NULL or [] — none.
  fields           JSON            NULL,
  needs_approval   TINYINT(1)      NOT NULL DEFAULT 0,
  -- hr   — once approved, HR handles it (status `open`).
  -- done — approval completes it (status `approved`).
  after_approval   ENUM('hr','done') NOT NULL DEFAULT 'hr',
  is_active        TINYINT(1)      NOT NULL DEFAULT 1,
  sort_order       INT             NOT NULL DEFAULT 100,
  created_by_name  VARCHAR(120)    NULL,
  updated_by_name  VARCHAR(120)    NULL,
  created_at       TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  UNIQUE KEY uq_hr_request_types_code (code)
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci;

-- The built-in types: the old categories, in the order the app listed them.
INSERT INTO hr_request_types (code, name, description, category, is_system, sort_order, created_by_name) VALUES
  ('profile_update', 'Profile update', 'A change to their phone, address, emergency contact or date of birth.', 'profile_update', 1, 0, 'System'),
  ('letter', 'Letter', 'An employment, salary or experience letter.', 'letter', 1, 10, 'System'),
  ('payroll', 'Payroll', 'A question about pay or a payslip.', 'payroll', 1, 20, 'System'),
  ('attendance', 'Attendance', 'A question about attendance.', 'attendance', 1, 30, 'System'),
  ('leave', 'Leave', 'A question about leave or a balance.', 'leave', 1, 40, 'System'),
  ('it', 'IT', 'A laptop, an account or anything technical.', 'it', 1, 50, 'System'),
  ('other', 'Other', 'Anything else for HR.', 'other', 1, 60, 'System')
ON DUPLICATE KEY UPDATE code = code;

ALTER TABLE hr_requests
  ADD COLUMN request_type_id INT UNSIGNED NULL AFTER category,
  -- The form as it was answered: [{ key, label, kind, value }] — labels kept, so a later
  -- change to the type's form never changes what an old request says.
  ADD COLUMN answers JSON NULL AFTER payload,
  MODIFY COLUMN status ENUM('pending','open','in_progress','approved','resolved','rejected','cancelled')
                NOT NULL DEFAULT 'open',
  ADD KEY idx_hr_requests_type (request_type_id);

-- Every existing request gets the built-in type of its category.
UPDATE hr_requests r JOIN hr_request_types t ON t.is_system = 1 AND t.code = r.category
   SET r.request_type_id = t.id
 WHERE r.request_type_id IS NULL;
