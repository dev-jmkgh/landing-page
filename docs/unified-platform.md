# Unified accounts, RBAC, app access and approval workflows — design proposal

Status: **all eight phases built** (one account per person; application access, the app
switcher, forgotten passwords; roles and permissions; requests on behalf and Permission; the
reporting hierarchy; approval workflows; web self-service; hardening). This began as steps
1–5 of the spec's "before implementation" list: what exists today, the target schema, the
migration strategy, what could break, and the build order. The decisions taken are in §7;
what was built is in §8, and where it differs from the proposal in §3, §8 is right.

---

## 1. What exists today

### Accounts: three tables, one human in up to three of them

| Table | Who | Signs in to | Role column |
|---|---|---|---|
| `admin_users` | website administrators | admin website (cookie) | none |
| `telecaller_users` | telecalling staff | telecaller app (Bearer `jmk-mobile`) | `admin`, `manager`, `supervisor`, `telecaller` |
| `hr_users` | HR employees | HR app (Bearer `jmk-hr`) | `employee`, `hr_manager`, `hr_admin` |

- The same email can hold a telecalling and an HR account **with different passwords and
  phone numbers**. That was a deliberate decision on 3 Oct 2026 ("login signup should be
  separate for both"). This spec reverses it.
- In the dev database `jmk`, 2 people already exist in both product tables, and both have
  a different phone number in each. Production will have its own overlaps, which the
  migration must handle without someone looking at each one.
- The website admin login falls back to `ADMIN_EMAIL` / `ADMIN_PASSWORD_HASH` from the
  environment when `admin_users` has no matching row. In `jmk`, `admin_users` is empty.
- 12 foreign keys point at `telecaller_users` and 14 at `hr_users`: leads, calls,
  attendance, leave, the leave ledger, payroll and others. Employee codes (`TC-…`, `EMP-…`)
  identify an account in one product.

### Sessions

- Website: an httpOnly cookie JWT with audience `jmk-admin` and CSRF double-submit.
  `sub` is the **email**. It is stateless; there is no session row.
- Telecaller app: a 15-minute access JWT with audience `jmk-mobile`, plus a rotating
  refresh row in `mobile_sessions`.
- HR app: the same shape, with audience `jmk-hr` and rows in `hr_sessions`.
- The audiences are what keep one app's token out of another app's routes. That stays.

### Authorisation

- Admin routes (`/api/admin/telecalling`, `/api/admin/hr`) map the cookie's email onto a
  `telecaller_users` row and use its **telecalling** role. `requireRole(...)` is used at 86
  places.
- **HR administration on the website is therefore gated by a telecalling role.** An HR
  person with no telecalling account cannot use the HR website at all.
- The HR app uses `requireHrRole` / `hasHrRole` (5 places) with a fixed rank:
  employee < hr_manager < hr_admin.
- The website shows every area (Website, Telecalling, HR) to everyone who signs in. Only the
  API refuses.

### Approvals are hardcoded per request type

| Request | Who decides today |
|---|---|
| Leave (Earned Leave, comp-off) | admin website only; full, partial or modified approval |
| Work from home, field work | the employee's `manager_id`, or an admin |
| Attendance correction (`hr_regularisations`) | the employee's manager, or an admin |
| HR request / ticket (`hr_requests`) | admin |

None of the request tables records **who created** a request. Every request is assumed to be
the employee's own.

### Constraints the design must respect

- Production migrations run as `jmk_app`, which has **no DROP, TRUNCATE, RENAME TABLE or
  standalone CREATE INDEX**. Indexes are declared inside `CREATE TABLE` or added with
  `ALTER TABLE … ADD INDEX`. Old columns and tables stay, unused, rather than being dropped.
- The migration runner applies `.sql` files in order, one transaction per file. DDL
  auto-commits, so schema changes and data moves go in **separate files**.
- The HR and telecaller apps have no over-the-air updates. **Installed builds must keep
  working** against the new API: same endpoints, same request and response shapes, same
  token audiences.

---

## 2. Target architecture

### The core idea: one account, with a profile per application

```
                  accounts  (one row per human: email, password, status)
                     │
      ┌──────────────┼──────────────────┐
 admin_users   telecaller_users      hr_users        ← application profiles, keep their ids
 (website)     (TC-0007, leads…)     (EMP-0003, attendance, leave, payroll…)
```

- `accounts` becomes the **only** place an email and a password live.
- The existing tables become application **profiles** linked by a new `account_id`
  (unique). They keep their ids, employee codes and every foreign key. **No historical
  row moves and no foreign key is rewritten.** That is what makes "preserve existing
  employee IDs and history" safe.
- The old `password_hash` / `email` columns on the profiles stay in place (they can't be
  dropped in production). They are kept in step for one release, then ignored.

### Access is three separate questions

1. **Can this account open this application?** → `account_app_access`. This is independent
   of roles.
2. **What may it do there?** → roles and permissions, per application.
3. **Whose records?** → a scope on each permission grant: own, team or all.

Every protected request checks all three on the server. The website's navigation is built
from the same answers, but hiding a link is never the control.

### Sessions and the app switcher

- **Website**: one sign-in page for every account with access to any web application. The
  cookie is httpOnly. Its `sub` becomes the account id instead of the email, and it carries
  a `session_version`. Changing the password, disabling the account or revoking access bumps
  the version, which kills open tabs on their next request.
- **App launcher**: `GET /api/auth/me` returns the account, the applications it may open
  (with their URLs) and its permissions in the current application.
  - The launcher in the shared header lists those applications and opens one in a new tab.
  - HR and Telecalling are on the same site and use the same API, so the new tab already
    has the session. **No token ever goes in a URL or in localStorage.**
  - A future application on its own server would sign in through a redirect-and-code
    exchange against this API. That is noted here and not built now.
- **Mobile apps** keep their endpoints (`/api/mobile/auth/*`, `/api/hr/auth/*`) and token
  audiences.
  - Login now checks `accounts` and then "does this account have access to this app?".
  - The token `sub` stays the **profile id**, so every installed build and every query that
    reads it is unchanged.
  - Signing up with an email that already has an account no longer creates a second
    account. It asks an admin to grant access to that app instead.

### Workflows decide *who* approves; each request type still decides *what approval does*

- The engine picks the workflow, works out the approvers stage by stage, records every
  action and moves the request along.
- When the last stage approves, it calls the request type's existing approval code.
  - For leave that is the current `decideLeave`, including partial approval, paid and
    unpaid days and the Earned Leave ledger.
  - None of that logic is rewritten.
- The seeded default workflows reproduce **today's rules exactly**: leave goes to HR,
  work from home and field work go to the reporting manager with HR as fallback, and so on.
  Switching the engine on changes nothing until an admin edits a workflow.

---

## 3. Schema

All new tables are InnoDB, utf8mb4, with indexes declared inline. `→` marks a foreign key.

### Accounts, applications, access

```
accounts                          -- built: migration 040
  id, email UNIQUE, name, password_hash, email_verified_at,
  status ENUM(active, disabled), session_version,
  password_changed_at, last_login_at, created_at, updated_at
  (is_super_admin arrives with RBAC, phase 3)

applications
  id, code UNIQUE (website, telecalling, hrm), name, web_url, icon, sort_order, is_active

account_app_access
  account_id → accounts, application_id → applications, is_enabled,
  granted_by → accounts, granted_at, revoked_at
  UNIQUE (account_id, application_id)

admin_users.account_id, telecaller_users.account_id, hr_users.account_id   (new, UNIQUE, → accounts)
```

### RBAC

```
roles
  id, application_id → applications, code, name, description, is_system, is_active
  UNIQUE (application_id, code)

permissions
  id, application_id → applications, code UNIQUE ('hrm.leave.approve'),
  module ('leave'), page, action ENUM(view, create, edit, delete, approve, reject,
  assign, export, manage), description

role_permissions                  -- the scope lives on the grant
  role_id → roles, permission_id → permissions, scope ENUM(own, team, all)
  PRIMARY KEY (role_id, permission_id)

role_includes                     -- reusable permission groups: a role can include another
  role_id → roles, included_role_id → roles

account_roles
  account_id → accounts, role_id → roles, granted_by → accounts, granted_at
  UNIQUE (account_id, role_id)
```

- The permission catalogue is **seeded from code**: each route declares the permission it
  needs, and a seed script registers it.
- Roles and their permissions are data: custom roles are created in the admin screen.
- The seeded system roles mirror today's behaviour:
  - HRM: Employee, Manager, HR Admin.
  - Telecalling: Telecaller, Supervisor, Manager, Admin.
  - Super Admin across everything.
- The old enum columns (`telecaller_users.role`, `hr_users.role`) are kept in step while old
  app builds still read roles from their tokens.

### Reporting hierarchy

```
hr_users.manager_id               -- exists; the direct reporting manager. Levels are the chain.
hr_departments.head_user_id       -- new → hr_users
approver_delegations              -- temporary or alternate approvers
  id, delegator_account_id → accounts, delegate_account_id → accounts,
  application_id → applications, starts_on, ends_on, reason, created_by → accounts
```

### Workflows

```
wf_definitions
  id, application_id, request_type ('leave', 'wfh', 'field', 'attendance_correction',
  'hr_request', …), name, description, priority, is_active, version, created_by, updated_at

wf_conditions                     -- all must hold for the workflow to apply
  id, definition_id → wf_definitions, field ('leave_type', 'days', 'half_day',
  'department_id', 'employment_status', 'created_on_behalf'),
  operator ENUM(eq, neq, in, gt, gte, lt, lte), value JSON

wf_stages
  id, definition_id → wf_definitions, stage_no, name,
  approver_kind ENUM(reporting_manager, manager_level, specific, department_head,
                     hr_team, role, group),
  approver_ref JSON               -- account ids, a level, a role id or a group id
  decision ENUM(any, all)         -- parallel stage: one approver is enough, or all must
  escalate_after_hours NULL, escalate_kind NULL, escalate_ref JSON NULL,
  fallback_kind NULL, fallback_ref JSON NULL, allow_request_changes

wf_approval_groups / wf_approval_group_members (group_id, account_id)

wf_instances                      -- one per request
  id, definition_id NULL, definition_snapshot JSON, request_type, request_id,
  subject_account_id, status ENUM(in_progress, approved, rejected,
  changes_requested, cancelled), current_stage_no, created_at, completed_at
  UNIQUE (request_type, request_id)

wf_tasks                          -- the approval inbox
  id, instance_id → wf_instances, stage_no, approver_account_id → accounts,
  via ENUM(direct, delegate, fallback, escalation),
  status ENUM(pending, approved, rejected, changes_requested, skipped, expired),
  due_at, acted_at, comment
  KEY (approver_account_id, status)

wf_history                        -- append-only
  id, instance_id, stage_no, actor_account_id, actor_name,
  action ENUM(submitted, approved, rejected, changes_requested, escalated,
              reassigned, resubmitted, cancelled, auto_approved),
  comment, meta JSON, created_at
```

- `definition_snapshot` freezes the workflow as it was when the request was submitted.
  Editing a workflow later changes future requests only, and history still makes sense.

### Requests created on someone's behalf

These columns are added to `hr_leave_requests`, `hr_regularisations`, `hr_requests` and
`hr_permission_requests` (built in phase 4, migration 044 — see §8):

```
created_by_account_id → accounts NULL, created_by_name, created_via ENUM(self, on_behalf)
```

- The **owner** stays `user_id`, the employee.
- The **creator** is the person who filled the form.
- Existing rows backfill to `self`.

### Audit

`audit_logs` stays as the single trail. It gains `account_id` and `subject_account_id`
columns (new, nullable) and records:
- account creation and merges;
- app access changes;
- role and permission changes;
- workflow edits;
- on-behalf requests;
- every approval action.

---

## 4. Migration strategy

The work is split into ordered files, each safe to run twice.

1. **Schema** (DDL only): new tables and new nullable columns.
2. **Accounts**: `INSERT … SELECT` from the three tables, matched on `LOWER(TRIM(email))`,
   guarded by `ON DUPLICATE KEY` / `NOT EXISTS`, inside one transaction.
   - Name and phone come from the most recently signed-in profile.
   - The other profile's values are recorded in the audit meta, not lost.
3. **Link**: `UPDATE <profile> SET account_id = …` wherever it is still null.
4. **App access**: one grant per existing, approved profile. Everyone keeps exactly the apps
   they can use today.
5. **Roles**: system roles and their permissions; each person's current enum role becomes an
   `account_roles` row.
   - Today's telecalling **admins** also get **HR Admin**, because today they are the ones
     administering HR on the website. Skipping this would lock HR administration out on the
     day of the switch.
   - Supervisors get read-only HR, matching the current `requireRole('supervisor')` reads.
6. **Default workflows** that reproduce today's approval rules.
7. **Backfill** `created_via = 'self'` on existing requests.

- Running the files again inserts nothing.
- A verification script prints counts before and after:
  - profiles with no account (must be 0);
  - emails in more than one profile (now one account each);
  - accounts with no app access.

### Same email, different passwords

Decided 23 Nov 2026: **the password of the app the person signed in to most recently
wins.**
- A profile that has never been signed in to loses to any that has, however new it is.
  Between profiles never used, the newest wins.
- The account takes the winning profile's password and name.
- Every profile on the account is then given the same hash. The other app's old password
  stops working, so the person may need telling which password to use.
- `041_accounts_merge.sql` does this.
- A profile row written later without an account (seeds, test fixtures) is linked the
  first time its email signs in (`account.service.ts`, `resolveAccount`).
  - The account's password, which is the one in use, stays.
  - Exception: when the account has no profile left (a demo seed wiped and rewrote its
    tables), the new row's password takes over.

### What phase 1 changed in behaviour

- **One password everywhere.** Sign-in on the website, the telecaller app and the HR app
  checks the account's password, then that app's profile. A wrong password, an unknown
  email and an account with no profile in that app all get the same refusal.
- **Sign-up with an email another app already has** joins that account and needs its
  existing password. A different password is refused on the password field: "This email
  already has a JMK account. Enter the password you already use with it." Installed app
  builds already show errors on that field, so no new APK is needed.
- **Admin "add employee"** for someone who already has an account sets that account's
  password and ends their other sessions. The response carries `existingAccount: true`,
  and the website says so.
- **Password change or reset, in any app or by any admin,** changes the account's
  password and ends the sessions in both phone apps.
- **Editing a telecaller's email** moves the whole account, so the HR profile moves too.
  An email another account holds is refused.
- **Unchanged:** endpoints, request and response shapes, token audiences and token
  `sub` (still the profile id). Each app still approves, deactivates or deletes its own
  profile independently. `ADMIN_EMAIL` / `ADMIN_PASSWORD_HASH` still works for the
  website when that email has no `admin_users` profile.

### Manual steps on deploy

1. Back up the production database first:
   `mysqldump jmk_global > before-unified-accounts.sql`. The app's DB user cannot DROP, so
   restoring this dump is the rollback.
2. Deploy, which runs the migrations.
3. Run the verification script and keep its output.
4. Confirm that `ADMIN_EMAIL` has become a Super Admin account. The environment fallback is
   then retired.

---

## 5. Compatibility and what could break

| Risk | Handling |
|---|---|
| Installed HR / telecaller app builds | Same endpoints, payloads and token audiences; the token `sub` stays the profile id. No new APK is needed for sign-in. |
| Same-email people whose passwords differ | The most recently used password wins. The other app's old password stops working, and the merge is in the audit log (`account_merged`). |
| HR admins on the website lose access when HR stops reading telecalling roles | The migration grants HR Admin to today's telecalling admins first, and the e2e suite asserts it. |
| Old tokens carrying a role that is no longer used | Access is now read from `account_roles` on each request, not from the token. |
| Website sessions keyed by email | New sessions use the account id. Old cookies are accepted for one release and mapped by email. |
| e2e "separation" sections assert one email cannot sign in to both apps | Rewritten: one account, two apps; tokens still refused across apps. |
| Production lacks DROP / RENAME | Nothing is dropped or renamed; old columns stay unused. |
| Approval rules move from code into data | The seeded workflows equal today's rules, so behaviour is unchanged until someone edits them. |

---

## 6. Build order

Each phase ships on its own, with its own e2e section, and leaves the system working.

| # | Phase | Delivers | Size |
|---|---|---|---|
| 1 | Unified accounts and sign-in | `accounts`, merge, the three sign-ins on one account, legacy passwords, "choose one password" | L |
| 2 | Application access and switcher | `applications`, access grants, checks on every request, launcher in the header, revocation via `session_version` | M |
| 3 | Central RBAC | roles, permissions and scopes; `requirePermission()` replaces `requireRole` / `requireHrRole` route by route; roles admin screen; navigation from permissions | L |
| 4 | Requests on behalf of employees | "New request for…" with an employee picker for leave, WFH, field work, corrections and HR requests; creator recorded and shown ("Added by HR"); audit | M |
| 5 | Reporting hierarchy | manager tree, department heads, temporary approvers | S–M |
| 6 | Workflow engine | builder, execution, approval inbox, escalation job, history; HR app team screen reads tasks | L |
| 7 | Web self-service and role dashboards | employees, managers and HR use the HR website with their own permissions | L |
| 8 | Hardening | permission-combination tests, docs, API reference | M |

**Phase 4 does not depend on 1–3.** Built first, it would record the creator as the
signed-in administrator and map that onto an account in phase 1. It is what was asked
for first ("admin/hr can create everything an employee creates, with a *for* option").

---

## 7. Decisions (23 Nov 2026)

1. **Merged passwords:** the most recently used password wins.
2. **Order:** the account foundation first, in the spec's phase order.
3. **"Permission" (a few hours off):** add it as a new request type, with an hours limit
   per month set by HR. It goes through the workflow like leave, and its hours do not count
   as absence. It is built with the on-behalf requests (phase 4).
4. **Half days:** Earned Leave stays whole days only.
5. **Forgotten passwords** (asked with phase 2): every app gets a "Forgot password?"
   flow. A 6-digit code is emailed, then the person sets a new password.

---

## 8. What was built

### Phase 1 — one account per person (migrations 040–041)

See §4, "What phase 1 changed in behaviour".

### Phase 2 — application access, the app switcher, forgotten passwords (migration 042)

**Tables**
- `applications`: hrm, telecalling, enquiries, each with the path where it opens on the
  website.
- `account_app_access`: an administrator's decision, on or off, with who made it and when.
- `account_password_resets`: emailed codes, stored as SHA-256.

**Access rule.** With no decision recorded, access follows the profiles, so nobody gained or
lost anything on the day it shipped:

| App | Default access |
|---|---|
| Telecalling | the person has a telecalling profile |
| HR Management | the person has an HR profile, **or** is a telecalling admin, manager or supervisor (they run the HR website pages today) |
| Website enquiries | the person has an `admin_users` profile |

- A recorded decision always wins over the default.
- The `ADMIN_EMAIL` account is never locked out.

**Checked on every request** (`access.service.ts`):
- Phone tokens and the website cookie now carry `acc` (account id) and `sv` (session
  version).
- Each request checks three things:
  - the account is switched on;
  - `sv` is still current (a password change, reset, account switch-off or "sign out
    everywhere" bumps it);
  - the account may open that app.
- Website routes are gated with `requireApp` (403 `app_access_revoked`, so no sign-in
  loop).
- Phone routes return 401, then the refresh fails, then sign-in explains why.
- Switching an app off also revokes that app's refresh sessions.

**Admin API** (`/api/admin/accounts`; telecalling admins until phase 3 RBAC):
- list and search accounts;
- switch an app on or off;
- switch a whole account on or off;
- sign out everywhere.

Guards and logging:
- An administrator cannot change their own access, and the main administrator cannot be
  switched off.
- Every change is audited.

**Website:**
- An **apps button** in the title bar lists only the apps the person can open, each opening
  in a new tab that shares the session. No token goes in the URL.
- The sidebar hides areas they can't open; an old bookmark shows "No access".
- New screen: **Administration → Accounts & access**.
- After sign-in, people land on their first app.

**Forgotten passwords** (`/api/auth/password/forgot` and `/reset`, shared by the website and
both phone apps):
- The request step gives the same answer for every address.
- One code per minute per account; a new code kills the old one.
- A code expires in 10 minutes and dies after 5 wrong guesses.
- On success the account's password changes everywhere, every session ends, and the reset
  is audited.

**New app builds needed:** HR app 1.4.0 and telecaller app 1.1.0, for the "Forgot
password?" screens. Older builds keep working, and their sign-in already shows the new
refusal messages.

### Phase 3 — roles and permissions (migration 043)

**Tables:** `permissions`, `roles`, `role_permissions`, `role_includes` (reusable
permission groups) and `account_roles`. Applications are `telecalling`, `hrm`,
`enquiries` and `platform` (what spans them: managing access and roles).

**The permission list lives in code** (`rbac.catalogue.ts`), around 70 permissions:
- `hrm.leave.approve`, `telecalling.leads.assign`, `telecalling.recordings.play`,
  `platform.roles.manage` and the rest.
- The app brings the tables into step with the list on the first check after start-up.
- A new permission goes to the built-in roles named in its `grants`.

**Built-in roles reproduce the old ladders exactly:**

| App | Built-in roles |
|---|---|
| Telecalling | telecaller < supervisor < manager < admin |
| HR app | employee < hr_manager < hr_admin |
| HR office (the website's HR pages) | office_viewer, used to be supervisor/manager reads < office_admin, used to be admin writes |
| Website enquiries | website_staff |
| Platform | administrator; super_admin, which grants everything |

**Default roles.** With no recorded choice, an account's roles follow its profiles, as
access does:
- the telecalling role column;
- the HR role column;
- an office role from the telecalling level;
- website_staff for an `admin_users` profile;
- administrator for a telecalling admin.

`ADMIN_EMAIL` holds every permission.

**Every check converted:**
- All 149 website admin routes and the HR app team routes name a permission with
  `requirePermission`.
- Service code asks `can(actor, …)` instead of comparing ranks: lead and call ownership
  scope, recordings, archive, delete, imports, and the HR team scope.
- `requireRole` and `requireHrRole` are gone.

**Older columns kept in step:**
- Each role has a `legacy_role`, the level the phone apps and older code read.
- Choosing roles sets the profile's role column to the highest level among them.
- A role change on the older staff screens swaps the built-in level among the chosen
  roles; custom roles stay.

**Website:**
- **Administration → Roles & permissions:** create and edit roles, tick permissions by
  module, include other roles.
- **Accounts & access:** change a person's roles per app, or "Use default".
- **Sidebar:** each item names its permission and shows only for people who hold it.
- **Blocked sections:** a section opened without the permission shows "No access".

**Not changed:**
- The phone apps' own routes (`/api/mobile/*`, the HR app's own-records routes) are still
  gated by sign-in, app access and ownership rather than named permissions.
- The Telecalling and HR website pages still act as the person's telecalling profile, so
  they need one. Web self-service for people without one is phase 7.

### Phase 4 — requests on behalf of employees, and Permission (migration 044)

**Who made it.** `hr_leave_requests`, `hr_regularisations` and `hr_requests` gained
`created_via` (`self` / `on_behalf`), `created_by_account_id` and `created_by_name`
(`src/modules/hr/onBehalf.ts`). Every older row is `self`. The employee stays the owner: the
request is in their app, counts against their balance, and they can comment on or withdraw
it as before. Every record the API returns carries `createdVia` and `createdByName`, and
both the website and the app show "Added by …".

**Raising for an employee** (website, `/api/admin/hr`):

| What | Endpoint | Needs | "Approve now" also needs |
|---|---|---|---|
| Leave, work from home, field work | `POST /leave-requests` (+ `GET /leave-requests/preview`, `/leave-requests/comp-off-days`) | `hrm.leave.create` | `hrm.leave.approve` |
| Attendance correction | `POST /regularisations` | `hrm.corrections.create` | `hrm.corrections.approve` |
| HR request (not a profile update — HR edits the record itself) | `POST /requests` | `hrm.requests.create` | — |
| Permission | `POST /permission-requests` (+ `/preview`, `/usage`) | `hrm.permission.create` | `hrm.permission.approve` |
| The employee picker | `GET /on-behalf/employees` | any of the four create permissions | — |

- The same rules as the employee's own request apply (dates, overlaps, balances), and the
  refusals are worded for HR ("their pending … request").
- Raising is not approving. It waits for a decision unless the creator ticks "approve now"
  and holds the approve permission; a refused approve-now leaves it pending and says why
  (`approvalError`).
- Raising and approving are two audit entries (`hr_*_created_on_behalf`, then the usual
  approval action).
- The employee is told (`added_for_you`, naming who), unless it was approved at once; then
  the approval notice says "The … Asha added for you … was approved". The manager's notice
  says who added it.
- A deleted employee, or one whose sign-up is not approved, takes nothing new.
- The new permissions go to the built-in `office_admin` role (`office_viewer` gets
  `hrm.permission.view`). A custom role can hold "create" without "approve" — a desk clerk.

**Permission** (`hr_permission_requests`, `src/modules/hr/permission/`): a few hours off within
a working day.
- HR setting `permissionMinutesPerMonth` (4 hours to start; 0 switches Permission off).
- The employee asks in the HR app (`/api/hr/permissions`): a working day, at least 15
  minutes, no leave that day, no overlap with another permission, at most 30 days back and
  90 ahead, and within the month's allowance counting pending and approved minutes. The app
  is told the policy, never the balance.
- HR decides on the website (Permission section, with a badge); an approval checks again,
  under the employee's lock, against approved minutes only. The employee may withdraw a
  pending one, or an approved one for a later day.
- **The day verdict** (`dayJudge.ts`): approved permission minutes count as worked, so two
  hours away never make the day a half day or an absence; and a permission that starts at or
  before the shift's start excuses a late arrival until it ends. Approving or withdrawing
  re-judges that day (never one inside an approved pay period).

**A correction fixed on the way.** Approving a correction that gave only one time (the usual
"I forgot to check out") wrote a session with no start and failed — after the request had
been marked approved. The missing end now comes from the day's own sessions (its first
check-in, or its last finished check-out); a correction that still cannot make a whole
session is refused with the reason and stays pending.

**Since phase 6** Permission is decided through its workflow like everything else, and any
approver it names finds it in their inbox (app or website).

**New app build needed:** HR app 1.5.0 for the Permission screens and "Added by HR". Older
builds keep working and simply do not offer Permission.

**Tests:** e2e section `hrOnBehalf` (about 70 checks).

### Phase 5 — the reporting hierarchy (migration 045)

- **The chain** is `hr_users.manager_id`, walked upwards (`hierarchy.service.ts`, at most 10
  levels; cycles were already refused where a manager is set).
- **Department heads**: `hr_departments.head_user_id`, set on the Organisation page
  (`PUT /api/admin/hr/departments/:id/head`, `hrm.hierarchy.manage`).
- **Stand-ins** (`approver_delegations`): for a stretch of days someone else may act on an
  approver's approvals as well as them. By account, so HR staff without an HR profile count.
  One level only; one stand-in at a time per person; at most 120 days; never oneself; never
  starting in the past. HR names them on the website; an approver names their own from the
  inbox (`/api/approvals/delegations`).
- **Reading it**: the org tree a level at a time (`/api/admin/hr/hierarchy/reports`), one
  person's chain (`/hierarchy/chain/:userId`). Permissions `hrm.hierarchy.view` / `.manage`.

### Phase 6 — approval workflows (migration 045)

**Tables** as proposed in §3, with two simplifications: no `changes_requested` (a request
is approved or rejected; the employee raises a new one), and pools — a task shared by
everyone holding a permission (`approver_permission`) — instead of a `role` approver kind,
which is the same thing stated precisely.

**Which workflow.** Each request type (leave, work from home, field work, attendance
correction, Permission) has a default — the catch-all — and may have more, each with
conditions (leave type, days, half day, minutes, department, employment status, raised on
behalf) and a priority. The highest-priority active one whose conditions all hold applies;
it is frozen on the request (`wf_instances.definition_snapshot`), so editing a workflow
(which bumps its version) changes future requests only.

**Who approves a stage**: the reporting manager, the Nth manager up, the department head,
named people, an approval group, or a pool. "One approver is enough" or "everyone must
approve". Nobody found → the stage's fallback → HR for that type, so no request is left
with no one. Optional escalation: a task still waiting after N hours gets the escalation
approvers added (the HR scheduler's tick). A stand-in sees and decides the tasks of whoever
they stand in for. Nobody decides their own request, by any path.

**The defaults reproduce the old rules exactly** — verified by the existing e2e sections
passing unchanged:

| Type | Default |
|---|---|
| Leave | HR: anyone holding `hrm.leave.approve` |
| Work from home, field work | the reporting manager, or the HR app's hr_admin (`hrm.team.view_all`); nobody → `hrm.leave.approve` |
| Attendance correction | the same, falling back to `hrm.corrections.approve` |
| Permission | HR: `hrm.permission.approve` |

and HR's power to decide any request at any time is now a named permission,
**`hrm.workflows.override`** (office admins by default). Taking it from a role makes
multi-stage workflows binding on that role.

**What approval does is unchanged.** The engine (`workflow.engine.ts`) calls each type's own
decision code at the final stage (`workflow.records.ts`): `decideLeave` with its partial
approval and Earned Leave ledger, the correction's attendance write, the permission's day
re-judging. A refusal there leaves the workflow where it was. Every decision path goes
through the engine: the website's queues (a task, or the override), the HR app's team routes
(a task is permission enough; without one, the team rules answer as before), and the inbox.

**The inbox** (`/api/approvals`) serves the HR app (Bearer), HR self-service and the HR
office (website session) alike: the tasks someone may act on now (their own, those they
stand in for, their pools), the request's full history, and their own stand-ins. Approvers
with an HR profile are notified (`approval_needed`); pools see badges.

**Keeping in step.** Requests raised start their workflow; withdrawing one ends it. A sweep
(each scheduler tick, and at most once a minute on inbox reads) gives any pending request
without a workflow its workflow — requests raised before the engine existed, or a start that
failed — and closes workflows whose request was decided some other way.

**Website**: HR → Workflows (the editor and approval groups), HR → Reporting lines (tree,
chains, stand-ins), department heads on Organisation, approval progress in the decide
dialogs. Permissions `hrm.workflows.view` / `.manage` / `.override`.

### Phase 7 — web self-service

- **One sign-in page for every account.** After a website profile and the root administrator
  (unchanged), any JMK account signs in with its password; the website shows what that
  account can open. An account with nothing there (a telecaller) is told so —
  `no_website_access`, only once the password is proved.
- **My HR**: anyone with an HR profile uses the HR app's own endpoints (`/api/hr/*`) with the
  website session — `requireHrActor` accepts the cookie, maps it onto the account's HR
  profile, checks HR Management access, and demands the CSRF header on writes. Punching in
  and out stays on the phone (`requireHrBearer`). Home is a role dashboard: their day,
  requests and notices; their team's day and approvals for a manager; a link to the HR pages
  for HR.
- **Approvals** on the website for everyone who approves, from the same inbox as the app.
- **HR staff with no telecalling profile** use the HR office pages their roles allow: the
  `/api/admin/hr` mount resolves the website session to their HR profile when there is no
  telecalling one (`requireOfficeActor`), and the app switcher offers HR accordingly. The
  session response carries `selfService.hr`.
- `audit_logs.account_id` records the account behind every entry, whichever profile acted.

### Phase 8 — hardening

- **The route catalogue** (`src/routeCatalogue.ts`) reads every route, its sign-in and its
  permission from the routers themselves (`requirePermission` and the auth middlewares tag
  themselves).
- **`npm run docs:api`** writes `docs/api-reference.md` from it: 320 routes.
- **The permission matrix** (e2e section `permissionMatrix`): every permission-guarded route
  reachable with an app token refuses an account holding none of its application's
  permissions (about 200 routes, every method — so the check runs before validation), and
  every guarded GET route admits an account holding just its permission (about 100); and no
  Telecalling or HR office route is left without a permission. A route added later is in the
  next run. (Routes reachable only with a website cookie — enquiries and job applications —
  stay with their own sections.)
- e2e sections `hrWorkflows` (hierarchy and workflows) and `hrSelfService` (phase 7).

**Deploy**: migrations 044 and 045 (additive; the default workflows are written by the API on
first use). HR app 1.5.0 carries Permission, "Added by", the approval inbox, approval progress
and stand-ins; older builds keep working (the team routes still answer them).

### Request types — any request, with its own form and approval steps (migration 046)

Asked for on 25 Nov 2026 ("they can create any workflow with approvers stages"): HR makes its
own kinds of request, not only the five built into the system.

- **`hr_request_types`**: a name, a description, a short **form** (up to 15 fields: short text,
  long text, number, date, yes/no, choice) and optionally **approval steps**. The old HR request
  categories are the built-in types; "Profile update" stays as it is (resolving one writes the
  employee's record).
- **A type with approval steps is a workflow kind of its own**, `request:<type id>`, built on
  HR → Workflows with the same builder as leave. Its first workflow is written when it gets
  steps: the reporting manager, HR when there is none. Conditions can test the form's numbers,
  choices and yes/no answers (`form.<key>` — "amount more than 50,000 adds an HR step").
- **A request** of such a type starts `pending`, goes through the engine like leave (record type
  `hr_request`, adapter in `workflow.records.ts`), and once approved is `open` for HR to handle,
  or `approved` when approval completes it (the type says which). Declined: `rejected`, with the
  approver's note. Without steps a request goes straight to HR, as before.
- **Answers are kept as asked** (`hr_requests.answers`: key, label, kind, value), so editing a
  type's form never changes an old request.
- **Who approves when nobody named can**: the new permission `hrm.requests.approve`, office
  admins by default.
- The old apps keep working: a request raised with a category becomes the built-in type of it.
- e2e section `hrRequestTypes`.

**Deploy**: migration 046 (additive: a new table, two columns, two new statuses). HR app 1.5.0
carries the type picker, the forms and the new statuses.
