'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useDialogs } from '@/components/admin/ConfirmDialog';
import { CellActions, CellStack, DataTable, type Column } from '@/components/admin/DataTable';
import { EmptyPanel, TableSkeleton, Tag } from '@/components/admin/telecalling/shared';
import { FormAlert } from '@/components/forms/Fields';
import { Dialog } from '@/components/ui/Dialog';
import {
  LEGACY_LEVELS,
  RBAC_APP_LABELS,
  RBAC_APP_ORDER,
  rolesApi,
  type CataloguePermission,
  type RbacApp,
  type Role,
} from '@/lib/accounts';
import { ApiError } from '@/lib/api';

/**
 * Roles & permissions: the roles in each app, what each may do, and custom roles.
 *
 * The built-in roles reproduce who could do what before roles existed. Their permissions
 * can be changed — that is how an organisation tunes the defaults — but they cannot be
 * renamed out of existence or deleted. Custom roles are made here and assigned to people
 * under Accounts & access.
 *
 * A custom role is made by copying the closest role and changing what differs. The copy
 * is a plain list of permissions, so it does not move when the original is edited later.
 * (A role can still include other roles — older roles may — but that is no longer offered
 * for new ones: "also includes everything in" read as a second, hidden permission list.)
 */

type Editing = { kind: 'edit'; role: Role } | { kind: 'new'; from: Role | null };

/** Everything a role lets someone do: its own permissions and those of the roles it includes. */
function effectivePermissions(role: Role, roles: Role[], catalogue: CataloguePermission[]): Set<string> {
  if (role.grantsAll) return new Set(catalogue.filter((entry) => entry.app === role.app).map((entry) => entry.code));
  const byId = new Map(roles.map((entry) => [entry.id, entry]));
  const codes = new Set<string>();
  const seen = new Set<number>();
  const walk = (current: Role) => {
    if (seen.has(current.id)) return;
    seen.add(current.id);
    for (const code of current.permissions) codes.add(code);
    for (const id of current.includes) {
      const included = byId.get(id);
      if (included) walk(included);
    }
  };
  walk(role);
  return codes;
}

const MODULE_LABELS: Record<string, string> = {
  access: 'Accounts & access',
  roles: 'Roles',
  enquiries: 'Enquiries',
  applications: 'Job applications',
  dashboard: 'Dashboard',
  employees: 'Employees',
  registrations: 'Sign-ups',
  leads: 'Leads',
  calls: 'Calls',
  recordings: 'Recordings',
  followups: 'Follow-ups',
  reports: 'Reports',
  imports: 'Lead imports',
  lead_sources: 'Lead sources',
  settings: 'Settings',
  audit: 'Audit log',
  broadcast: 'Broadcast',
  organisation: 'Organisation',
  hierarchy: 'Reporting lines',
  workflows: 'Approval workflows',
  workplaces: 'Workplaces & shifts',
  attendance: 'Attendance',
  corrections: 'Attendance corrections',
  leave: 'Leave',
  permission: 'Permission (hours off)',
  requests: 'HR requests',
  documents: 'Documents',
  notifications: 'Notices',
  payroll: 'Payroll',
  team: 'Team (HR app)',
};

export function RolesPanel({
  onUnauthorized,
  initialApp = 'telecalling',
}: {
  onUnauthorized: () => void;
  /** The app to open on — "New custom role" on a person's detail opens their app here. */
  initialApp?: RbacApp;
}) {
  const [app, setApp] = useState<RbacApp>(initialApp);
  const [roles, setRoles] = useState<Role[] | null>(null);
  const [catalogue, setCatalogue] = useState<CataloguePermission[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setError(null);
      try {
        const [list, permissions] = await Promise.all([rolesApi.list(signal), rolesApi.catalogue(signal)]);
        setRoles(list);
        setCatalogue(permissions);
      } catch (caught) {
        if (caught instanceof DOMException && caught.name === 'AbortError') return;
        if (caught instanceof ApiError && caught.status === 401) return onUnauthorized();
        setError(caught instanceof ApiError ? caught.message : 'Could not load the roles.');
      }
    },
    [onUnauthorized],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const visible = (roles ?? []).filter((role) => role.app === app);

  const columns: Column<Role>[] = [
    {
      key: 'name',
      header: 'Role',
      render: (role) => (
        <CellStack primary={role.name} secondary={role.description ?? undefined}>
          {role.isSystem ? <Tag tone="neutral">Built-in</Tag> : <Tag tone="progress">Custom</Tag>}
          {!role.isActive ? <Tag tone="bad">Switched off</Tag> : null}
        </CellStack>
      ),
    },
    {
      key: 'permissions',
      header: 'Permissions',
      width: '9rem',
      render: (role) => (role.grantsAll ? 'Everything' : `${role.permissions.length}${role.includes.length ? ` + ${role.includes.length} included` : ''}`),
    },
    {
      key: 'level',
      header: 'Phone app',
      width: '10rem',
      render: (role) => LEGACY_LEVELS[role.app]?.find((level) => level.value === role.legacyRole)?.label ?? '—',
    },
    { key: 'assigned', header: 'Chosen for', width: '8rem', render: (role) => `${role.assignedCount} people` },
    {
      key: 'actions',
      header: '',
      align: 'end',
      width: '12rem',
      render: (role) => (
        <CellActions>
          <button
            type="button"
            className="btn btn--outline btn--sm"
            title={`A new custom role that starts with what ${role.name} may do`}
            onClick={() => setEditing({ kind: 'new', from: role })}
          >
            Copy
          </button>
          {role.grantsAll ? null : (
            <button type="button" className="btn btn--outline btn--sm" onClick={() => setEditing({ kind: 'edit', role })}>
              Edit
            </button>
          )}
        </CellActions>
      ),
    },
  ];

  const builtIn = visible.filter((role) => role.isSystem);
  const custom = visible.filter((role) => !role.isSystem);

  return (
    <>
      <p className="tc-muted" style={{ marginTop: 0, maxWidth: '46rem' }}>
        Each app has its own roles. The built-in ones match the usual levels. For anything in between, copy the
        closest role and change what differs. Give people their app and role under Accounts &amp; access. A change to a
        role applies straight away to everyone who holds it.
      </p>

      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}
      {error ? <FormAlert variant="error">{error}</FormAlert> : null}

      <div className="admin-tabs" role="tablist" aria-label="Applications">
        {RBAC_APP_ORDER.map((code) => (
          <button
            key={code}
            type="button"
            role="tab"
            className="admin-tab"
            aria-selected={app === code}
            onClick={() => setApp(code)}
          >
            {RBAC_APP_LABELS[code]}
          </button>
        ))}
      </div>

      {roles === null ? (
        <TableSkeleton rows={4} />
      ) : (
        <>
          <section className="roles-section" aria-labelledby="roles-builtin">
            <h3 className="roles-section__title" id="roles-builtin">
              Built-in roles
            </h3>
            {builtIn.length === 0 ? (
              <p className="tc-muted">None in {RBAC_APP_LABELS[app]}.</p>
            ) : (
              <DataTable columns={columns} rows={builtIn} rowKey={(role) => role.id} minWidth="44rem" caption={`Built-in roles in ${RBAC_APP_LABELS[app]}`} />
            )}
          </section>

          <section className="roles-section" aria-labelledby="roles-custom">
            <div className="roles-section__head">
              <h3 className="roles-section__title" id="roles-custom">
                Custom roles
              </h3>
              <button type="button" className="btn btn--primary btn--sm" onClick={() => setEditing({ kind: 'new', from: null })}>
                New custom role
              </button>
            </div>
            {custom.length === 0 ? (
              <EmptyPanel
                title={`No custom roles in ${RBAC_APP_LABELS[app]} yet`}
                message="Copy the built-in role closest to what someone needs, then change what differs."
              />
            ) : (
              <DataTable columns={columns} rows={custom} rowKey={(role) => role.id} minWidth="44rem" caption={`Custom roles in ${RBAC_APP_LABELS[app]}`} />
            )}
          </section>
        </>
      )}

      {editing ? (
        <RoleDialog
          app={editing.kind === 'edit' ? editing.role.app : (editing.from?.app ?? app)}
          role={editing.kind === 'edit' ? editing.role : null}
          from={editing.kind === 'new' ? editing.from : null}
          roles={roles ?? []}
          catalogue={catalogue}
          onClose={() => setEditing(null)}
          onSaved={(message) => {
            setEditing(null);
            setNotice(message);
            void load();
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </>
  );
}

function RoleDialog({
  app,
  role,
  from,
  roles,
  catalogue,
  onClose,
  onSaved,
  onUnauthorized,
}: {
  app: RbacApp;
  /** The role being edited; null for a new one. */
  role: Role | null;
  /** A new role's starting point: the role it copies, or null to start empty. */
  from: Role | null;
  roles: Role[];
  catalogue: CataloguePermission[];
  onClose: () => void;
  onSaved: (message: string) => void;
  onUnauthorized: () => void;
}) {
  const dialogs = useDialogs();
  const [startFrom, setStartFrom] = useState<Role | null>(from);
  const [name, setName] = useState(role?.name ?? (from ? `Copy of ${from.name}` : ''));
  const [description, setDescription] = useState(role?.description ?? from?.description ?? '');
  /*
   * The phone-app level the role sets ('' for none). Not a choice in this dialog: a role is
   * about the website. A copy keeps the level of the role it copies; a role made from
   * nothing leaves the phone app as the person's profile has it.
   */
  const [legacyRole, setLegacyRole] = useState<string>(role ? (role.legacyRole ?? '') : (from?.legacyRole ?? ''));
  const [chosen, setChosen] = useState<Set<string>>(() =>
    role ? new Set(role.permissions) : from ? effectivePermissions(from, roles, catalogue) : new Set(),
  );
  const [includes, setIncludes] = useState<Set<number>>(new Set(role?.includes ?? []));
  const [active, setActive] = useState(role?.isActive ?? true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const groups = useMemo(() => {
    const byModule = new Map<string, CataloguePermission[]>();
    for (const permission of catalogue.filter((entry) => entry.app === app)) {
      byModule.set(permission.module, [...(byModule.get(permission.module) ?? []), permission]);
    }
    return [...byModule.entries()];
  }, [catalogue, app]);

  // Roles this one already includes (older roles may). Only those are listed, to be dropped.
  const included = roles.filter((entry) => entry.app === app && (role?.includes ?? []).includes(entry.id));
  // What a new role can start as: any role in the app, built-in first.
  const sources = roles
    .filter((entry) => entry.app === app)
    .sort((a, b) => Number(b.isSystem) - Number(a.isSystem) || a.name.localeCompare(b.name));
  const levels = LEGACY_LEVELS[app];

  /** Starts the new role as a copy of another: its permissions and base level. */
  const startAs = (source: Role | null) => {
    setStartFrom(source);
    setChosen(source ? effectivePermissions(source, roles, catalogue) : new Set());
    setLegacyRole(source?.legacyRole ?? '');
    // A name the copy gave is renamed with it; one the admin typed is theirs.
    setName((current) =>
      current.trim() === '' || current.startsWith('Copy of ') ? (source ? `Copy of ${source.name}` : '') : current,
    );
  };

  const toggle = (code: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });

  const save = async () => {
    const local: Record<string, string> = {};
    if (name.trim().length < 2) local.name = 'Give the role a name.';
    setErrors(local);
    if (Object.keys(local).length > 0) return;

    setBusy(true);
    setError(null);
    const input = {
      name: name.trim(),
      description: description.trim() || null,
      legacyRole: levels ? legacyRole || null : null,
      permissions: [...chosen],
      includes: [...includes],
      isActive: active,
    };
    try {
      if (role) {
        await rolesApi.update(role.id, input);
        onSaved(`${input.name} saved. It applies straight away to everyone who holds it.`);
      } else {
        await rolesApi.create(app, input);
        onSaved(`${input.name} created. Choose it for people under Accounts & access.`);
      }
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onUnauthorized();
      if (caught instanceof ApiError) {
        setErrors(caught.fieldErrors ?? {});
        setError(caught.message);
      } else {
        setError('Could not save the role.');
      }
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!role) return;
    const confirmed = await dialogs.confirm({
      title: `Delete ${role.name}?`,
      message:
        role.assignedCount > 0
          ? `${role.assignedCount} ${role.assignedCount === 1 ? 'person holds' : 'people hold'} it. They lose it now, and keep their other roles.`
          : 'Nobody holds it.',
      confirmLabel: 'Delete role',
      danger: true,
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      const result = await rolesApi.remove(role.id);
      onSaved(`${role.name} deleted${result.unassigned ? `, and taken from ${result.unassigned} ${result.unassigned === 1 ? 'person' : 'people'}` : ''}.`);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onUnauthorized();
      setError(caught instanceof ApiError ? caught.message : 'Could not delete the role.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={onClose} title={role ? role.name : 'New role'} className="tc-dialog" dismissOnBackdrop={false}>
      <div className="tc-dialog__head">
        <p className="tc-dialog__eyebrow">{RBAC_APP_LABELS[app]}</p>
        <h2 className="tc-dialog__title">{role ? `Edit ${role.name}` : `New custom role in ${RBAC_APP_LABELS[app]}`}</h2>
        {role?.isSystem ? (
          <p className="tc-dialog__sub">A built-in role. You can change what it may do; it cannot be deleted.</p>
        ) : !role && startFrom ? (
          <p className="tc-dialog__sub">
            Starts with everything {startFrom.name} may do. Change what differs; {startFrom.name} itself stays as it is.
          </p>
        ) : null}
      </div>

      <div className="tc-dialog__body">
        {error ? <FormAlert variant="error">{error}</FormAlert> : null}

        <section className="tc-dialog__section" aria-labelledby="role-about">
          <h3 className="tc-dialog__section-title" id="role-about">
            About
          </h3>
          {!role ? (
            <div className="field">
              <label className="field__label" htmlFor="role-from">
                Start from
              </label>
              <select
                id="role-from"
                className="input"
                value={startFrom ? String(startFrom.id) : ''}
                onChange={(event) => startAs(sources.find((entry) => String(entry.id) === event.target.value) ?? null)}
              >
                <option value="">Nothing: tick the permissions yourself</option>
                {sources.map((source) => (
                  <option key={source.id} value={String(source.id)}>
                    A copy of {source.name}
                    {source.isSystem ? ' (built-in)' : ''}
                  </option>
                ))}
              </select>
              <p className="field__hint">Fills in the permissions below from that role. Change any of them after.</p>
            </div>
          ) : null}
          <div className="field">
            <label className="field__label" htmlFor="role-name">
              Name
            </label>
            <input id="role-name" className="input" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
            {errors.name ? <p className="field__error">{errors.name}</p> : null}
          </div>
          <div className="field">
            <label className="field__label" htmlFor="role-description">
              Description
            </label>
            <input
              id="role-description"
              className="input"
              value={description}
              maxLength={255}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
          {levels ? (
            <p className="roles-phone">
              <span className="roles-phone__label">{app === 'hrm' ? 'HR app' : 'Telecaller app'}</span>
              <span>
                {legacyRole
                  ? `${levels.find((level) => level.value === legacyRole)?.label ?? legacyRole} screens${
                      !role && startFrom ? `, as in ${startFrom.name}` : ''
                    }.`
                  : 'Not changed by this role: it stays as set on the person’s profile.'}
              </span>
              {errors.legacyRole ? <span className="field__error">{errors.legacyRole}</span> : null}
            </p>
          ) : null}
          {!role?.isSystem ? (
            <label className="roles-check">
              <input type="checkbox" checked={active} onChange={(event) => setActive(event.target.checked)} />
              <span>Switched on</span>
            </label>
          ) : null}
        </section>

        <section className="tc-dialog__section" aria-labelledby="role-permissions">
          <h3 className="tc-dialog__section-title" id="role-permissions">
            Permissions ({chosen.size})
          </h3>
          {errors.permissions ? <p className="field__error">{errors.permissions}</p> : null}
          <div className="roles-groups">
            {groups.map(([module, permissions]) => (
              <fieldset key={module} className="roles-group">
                <legend>{MODULE_LABELS[module] ?? module}</legend>
                {permissions.map((permission) => (
                  <label key={permission.code} className="roles-check">
                    <input type="checkbox" checked={chosen.has(permission.code)} onChange={() => toggle(permission.code)} />
                    <span>{permission.label}</span>
                  </label>
                ))}
              </fieldset>
            ))}
          </div>
        </section>

        {included.length > 0 ? (
          <section className="tc-dialog__section" aria-labelledby="role-includes">
            <h3 className="tc-dialog__section-title" id="role-includes">
              Also gets everything in
            </h3>
            <p className="field__hint">
              On top of the permissions above. Untick a role to stop that; tick its permissions above if they are still
              needed.
            </p>
            {errors.includes ? <p className="field__error">{errors.includes}</p> : null}
            <div className="roles-groups">
              {included.map((other) => (
                <label key={other.id} className="roles-check">
                  <input
                    type="checkbox"
                    checked={includes.has(other.id)}
                    onChange={() =>
                      setIncludes((current) => {
                        const next = new Set(current);
                        if (next.has(other.id)) next.delete(other.id);
                        else next.add(other.id);
                        return next;
                      })
                    }
                  />
                  <span>{other.name}</span>
                </label>
              ))}
            </div>
          </section>
        ) : null}
      </div>

      <div className="tc-dialog__foot">
        {role && !role.isSystem ? (
          <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => void remove()}>
            Delete role
          </button>
        ) : null}
        <button type="button" className="btn btn--ghost" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void save()}>
          {busy ? 'Saving…' : role ? 'Save role' : 'Create role'}
        </button>
      </div>
    </Dialog>
  );
}
