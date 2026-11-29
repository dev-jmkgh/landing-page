-- =============================================================================
-- 045 — Reporting hierarchy and approval workflows (phases 5 and 6 of
-- docs/unified-platform.md)
--
-- 1. HIERARCHY. `hr_users.manager_id` is already the direct reporting line; the chain
--    above it is the managers' managers. A department may now name its HEAD, and anyone
--    may hand their approvals to someone else for a while (`approver_delegations`) — on
--    leave, say. Delegations are by ACCOUNT, because an approver may be HR staff with no
--    HR app profile.
--
-- 2. WORKFLOWS. Who approves a request is data, not code:
--      wf_definitions        one workflow per request type, chosen by its conditions
--      wf_conditions         all must hold for the workflow to apply
--      wf_stages             in order; each needs one approver ('any') or all ('all')
--      wf_stage_approvers    who approves a stage, who it escalates to, and who takes
--                            it when nobody else can (a fallback)
--      wf_approval_groups    named sets of accounts, for a stage
--      wf_instances          one per request, with the workflow frozen as it was then
--      wf_tasks              the approval inbox: one row per approver (or per pool —
--                            "anyone holding hrm.leave.approve")
--      wf_history            append-only: who did what, at which stage
--    The default workflows (written by the application on first use) reproduce the
--    approval rules that were in code: nothing changes until an administrator edits one.
--
-- 3. AUDIT. `audit_logs.account_id`: the account behind every entry from now on — an
--    actor's profile id alone does not say which table it is from.
--
-- DDL only; every table has its indexes inline (the production user cannot CREATE INDEX).
-- =============================================================================

ALTER TABLE hr_departments
  ADD COLUMN head_user_id BIGINT UNSIGNED NULL,
  ADD CONSTRAINT fk_hr_departments_head FOREIGN KEY (head_user_id) REFERENCES hr_users (id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS approver_delegations (
  id                    BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  delegator_account_id  BIGINT UNSIGNED NOT NULL,
  delegate_account_id   BIGINT UNSIGNED NOT NULL,
  -- Inclusive, the company's calendar days.
  starts_on             DATE            NOT NULL,
  ends_on               DATE            NOT NULL,
  reason                VARCHAR(300)    NULL,
  created_by_account_id BIGINT UNSIGNED NULL,
  created_by_name       VARCHAR(120)    NULL,
  revoked_at            DATETIME        NULL,
  revoked_by_name       VARCHAR(120)    NULL,
  created_at            TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  KEY idx_approver_delegations_delegator (delegator_account_id, ends_on),
  KEY idx_approver_delegations_delegate (delegate_account_id, ends_on),
  CONSTRAINT fk_approver_delegations_delegator FOREIGN KEY (delegator_account_id) REFERENCES accounts (id) ON DELETE CASCADE,
  CONSTRAINT fk_approver_delegations_delegate FOREIGN KEY (delegate_account_id) REFERENCES accounts (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wf_definitions (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  -- leave | wfh | field | attendance_correction | permission
  workflow_type   VARCHAR(40)     NOT NULL,
  name            VARCHAR(120)    NOT NULL,
  description     VARCHAR(300)    NULL,
  -- Highest first among the active workflows whose conditions all hold.
  priority        INT             NOT NULL DEFAULT 0,
  -- The catch-all for its type: no conditions, never switched off or deleted.
  is_default      TINYINT(1)      NOT NULL DEFAULT 0,
  is_active       TINYINT(1)      NOT NULL DEFAULT 1,
  version         INT UNSIGNED    NOT NULL DEFAULT 1,
  created_by_name VARCHAR(120)    NULL,
  updated_by_name VARCHAR(120)    NULL,
  created_at      TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  -- One default per type, enforced by the database.
  default_key     VARCHAR(40)     GENERATED ALWAYS AS (IF(is_default = 1, workflow_type, NULL)) STORED,

  PRIMARY KEY (id),
  UNIQUE KEY uq_wf_definitions_default (default_key),
  KEY idx_wf_definitions_pick (workflow_type, is_active, priority)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wf_conditions (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  definition_id BIGINT UNSIGNED NOT NULL,
  -- leave_type_id | days | half_day | minutes | department_id | employment_status | created_on_behalf
  field         VARCHAR(40)     NOT NULL,
  operator      ENUM('eq','neq','in','gt','gte','lt','lte') NOT NULL,
  value         JSON            NOT NULL,

  PRIMARY KEY (id),
  KEY idx_wf_conditions_definition (definition_id),
  CONSTRAINT fk_wf_conditions_definition FOREIGN KEY (definition_id) REFERENCES wf_definitions (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wf_stages (
  id                   BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  definition_id        BIGINT UNSIGNED  NOT NULL,
  stage_no             TINYINT UNSIGNED NOT NULL,
  name                 VARCHAR(120)     NOT NULL,
  -- any: one approver is enough; all: every approver must approve.
  decision             ENUM('any','all') NOT NULL DEFAULT 'any',
  -- Escalate a task still waiting after this many hours. NULL: never.
  escalate_after_hours SMALLINT UNSIGNED NULL,

  PRIMARY KEY (id),
  UNIQUE KEY uq_wf_stages_order (definition_id, stage_no),
  CONSTRAINT fk_wf_stages_definition FOREIGN KEY (definition_id) REFERENCES wf_definitions (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wf_stage_approvers (
  id         BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  stage_id   BIGINT UNSIGNED  NOT NULL,
  purpose    ENUM('approver','escalation','fallback') NOT NULL DEFAULT 'approver',
  kind       ENUM('reporting_manager','manager_level','department_head','specific','group','permission') NOT NULL,
  -- manager_level: {"level": 2}; specific: {"accountIds": [..]}; group: {"groupId": 1};
  -- permission: {"code": "hrm.leave.approve"}; the others: null.
  ref        JSON             NULL,
  sort_order SMALLINT UNSIGNED NOT NULL DEFAULT 0,

  PRIMARY KEY (id),
  KEY idx_wf_stage_approvers_stage (stage_id, purpose, sort_order),
  CONSTRAINT fk_wf_stage_approvers_stage FOREIGN KEY (stage_id) REFERENCES wf_stages (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wf_approval_groups (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name        VARCHAR(120)    NOT NULL,
  description VARCHAR(300)    NULL,
  is_active   TINYINT(1)      NOT NULL DEFAULT 1,
  created_at  TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  UNIQUE KEY uq_wf_approval_groups_name (name)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wf_approval_group_members (
  group_id   BIGINT UNSIGNED NOT NULL,
  account_id BIGINT UNSIGNED NOT NULL,
  added_at   TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,

  PRIMARY KEY (group_id, account_id),
  KEY idx_wf_group_members_account (account_id),
  CONSTRAINT fk_wf_group_members_group FOREIGN KEY (group_id) REFERENCES wf_approval_groups (id) ON DELETE CASCADE,
  CONSTRAINT fk_wf_group_members_account FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wf_instances (
  id                  BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  -- leave_request | regularisation | permission_request, and its id
  record_type         VARCHAR(40)      NOT NULL,
  record_id           BIGINT UNSIGNED  NOT NULL,
  workflow_type       VARCHAR(40)      NOT NULL,
  definition_id       BIGINT UNSIGNED  NULL,
  definition_version  INT UNSIGNED     NULL,
  -- The workflow as it was when the request was submitted: editing it later changes
  -- future requests only, and this request's history still reads true.
  definition_snapshot JSON             NOT NULL,
  subject_user_id     BIGINT UNSIGNED  NOT NULL,
  subject_account_id  BIGINT UNSIGNED  NULL,
  status              ENUM('in_progress','approved','rejected','cancelled') NOT NULL DEFAULT 'in_progress',
  current_stage_no    TINYINT UNSIGNED NOT NULL DEFAULT 1,
  created_at          TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at        DATETIME         NULL,

  PRIMARY KEY (id),
  UNIQUE KEY uq_wf_instances_record (record_type, record_id),
  KEY idx_wf_instances_status (status, created_at),
  KEY idx_wf_instances_subject (subject_user_id, status)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wf_tasks (
  id                  BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  instance_id         BIGINT UNSIGNED  NOT NULL,
  stage_no            TINYINT UNSIGNED NOT NULL,
  -- One approver, or a pool: anyone holding `approver_permission`. Exactly one is set.
  approver_account_id BIGINT UNSIGNED  NULL,
  approver_permission VARCHAR(80)      NULL,
  -- "Priya Nair", "HR (anyone who approves leave)" — as it read when the task was made.
  approver_label      VARCHAR(160)     NOT NULL,
  via                 ENUM('direct','fallback','escalation') NOT NULL DEFAULT 'direct',
  status              ENUM('pending','approved','rejected','skipped') NOT NULL DEFAULT 'pending',
  due_at              DATETIME         NULL,
  escalated_at        DATETIME         NULL,
  acted_at            DATETIME         NULL,
  acted_by_account_id BIGINT UNSIGNED  NULL,
  acted_by_name       VARCHAR(120)     NULL,
  comment             VARCHAR(500)     NULL,
  created_at          TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  KEY idx_wf_tasks_instance (instance_id, stage_no, status),
  KEY idx_wf_tasks_account (approver_account_id, status, created_at),
  KEY idx_wf_tasks_pool (approver_permission, status, created_at),
  KEY idx_wf_tasks_due (status, due_at),
  CONSTRAINT fk_wf_tasks_instance FOREIGN KEY (instance_id) REFERENCES wf_instances (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wf_history (
  id               BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  instance_id      BIGINT UNSIGNED  NOT NULL,
  stage_no         TINYINT UNSIGNED NULL,
  actor_account_id BIGINT UNSIGNED  NULL,
  actor_name       VARCHAR(120)     NULL,
  action           ENUM('submitted','approved','rejected','stage_completed','escalated','reassigned','cancelled','overridden','closed')
                   NOT NULL,
  comment          VARCHAR(500)     NULL,
  meta             JSON             NULL,
  created_at       TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  KEY idx_wf_history_instance (instance_id, id),
  CONSTRAINT fk_wf_history_instance FOREIGN KEY (instance_id) REFERENCES wf_instances (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

ALTER TABLE audit_logs
  ADD COLUMN account_id BIGINT UNSIGNED NULL,
  ADD INDEX idx_audit_logs_account (account_id, created_at);
