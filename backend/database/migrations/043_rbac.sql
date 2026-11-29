-- =============================================================================
-- 043 — Roles and permissions
--
-- Phase 3 of the unified platform (docs/unified-platform.md).
--
-- PERMISSIONS are named actions in one application: `hrm.leave.approve`,
-- `telecalling.leads.assign`, `platform.access.manage`. The list lives in code
-- (backend/src/modules/accounts/rbac.catalogue.ts) because every route names the
-- permission it needs. The application keeps this table in step with that list
-- the first time it checks a permission, so a new permission is a code change,
-- never a hand-written INSERT.
--
-- ROLES are sets of permissions in one application ('platform' for the ones that
-- span applications, such as managing access). The built-in roles reproduce
-- exactly who could do what before this migration; an administrator can create
-- custom roles, and a role can include another role's permissions (a reusable
-- permission group).
--
-- `legacy_role` is the role an older part of the system still reads: the role
-- the phone apps receive in their tokens and the telecalling and HR role columns.
-- Assigning a role with one keeps that column in step.
--
-- ACCOUNT ROLES are an administrator's explicit choice for an account in one
-- application. With none, the account's roles in that application follow its
-- profiles, exactly as before: a telecaller's telecalling role, an HR employee's
-- HR role, and so on. So nobody's abilities change on the day this ships.
-- =============================================================================

CREATE TABLE IF NOT EXISTS permissions (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT,
  code        VARCHAR(80)  NOT NULL,
  app         VARCHAR(40)  NOT NULL,
  module      VARCHAR(40)  NOT NULL,
  action      VARCHAR(40)  NOT NULL,
  label       VARCHAR(160) NOT NULL,
  sort_order  INT          NOT NULL DEFAULT 0,
  created_at  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  UNIQUE KEY uq_permissions_code (code),
  KEY idx_permissions_app (app, sort_order)
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS roles (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT,
  app             VARCHAR(40)  NOT NULL,
  code            VARCHAR(60)  NOT NULL,
  name            VARCHAR(80)  NOT NULL,
  description     VARCHAR(255) NULL,
  legacy_role     VARCHAR(40)  NULL,
  is_system       TINYINT(1)   NOT NULL DEFAULT 0,
  -- Every permission in every application, including ones added later.
  grants_all      TINYINT(1)   NOT NULL DEFAULT 0,
  is_active       TINYINT(1)   NOT NULL DEFAULT 1,
  created_by_name VARCHAR(120) NULL,
  created_at      TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  UNIQUE KEY uq_roles_app_code (app, code)
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id       INT UNSIGNED NOT NULL,
  permission_id INT UNSIGNED NOT NULL,

  PRIMARY KEY (role_id, permission_id),
  KEY idx_role_permissions_permission (permission_id),
  CONSTRAINT fk_role_permissions_role FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE CASCADE,
  CONSTRAINT fk_role_permissions_permission FOREIGN KEY (permission_id) REFERENCES permissions (id) ON DELETE CASCADE
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS role_includes (
  role_id          INT UNSIGNED NOT NULL,
  included_role_id INT UNSIGNED NOT NULL,

  PRIMARY KEY (role_id, included_role_id),
  KEY idx_role_includes_included (included_role_id),
  CONSTRAINT fk_role_includes_role FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE CASCADE,
  CONSTRAINT fk_role_includes_included FOREIGN KEY (included_role_id) REFERENCES roles (id) ON DELETE CASCADE
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS account_roles (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  account_id      BIGINT UNSIGNED NOT NULL,
  role_id         INT UNSIGNED    NOT NULL,
  -- The role's application, copied so "this account's roles in HR" is one index read.
  app             VARCHAR(40)     NOT NULL,
  granted_by_name VARCHAR(120)    NULL,
  granted_at      DATETIME        NOT NULL,

  PRIMARY KEY (id),
  UNIQUE KEY uq_account_roles (account_id, role_id),
  KEY idx_account_roles_app (account_id, app),
  KEY idx_account_roles_role (role_id),
  CONSTRAINT fk_account_roles_account FOREIGN KEY (account_id) REFERENCES accounts (id),
  CONSTRAINT fk_account_roles_role FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE CASCADE
) ENGINE = InnoDB
  DEFAULT CHARSET = utf8mb4
  COLLATE = utf8mb4_unicode_ci;
