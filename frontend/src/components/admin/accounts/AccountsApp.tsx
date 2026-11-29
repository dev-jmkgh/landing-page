'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AdminShell } from '@/components/admin/AdminShell';
import { useDialogs } from '@/components/admin/ConfirmDialog';
import { CellStack, DataTable, type Column } from '@/components/admin/DataTable';
import { AdminSessionLoader } from '@/components/admin/Loader';
import { DateTimeCell, EmptyPanel, Pager, TableSkeleton, Tag } from '@/components/admin/telecalling/shared';
import { useAdminAccess, useAdminSession } from '@/components/admin/useAdminSession';
import { FormAlert } from '@/components/forms/Fields';
import { Dialog } from '@/components/ui/Dialog';
import {
  APP_LABELS,
  APP_ORDER,
  RBAC_APP_LABELS,
  RBAC_APP_ORDER,
  accountsApi,
  rolesApi,
  type AccountAppRoles,
  type AccountPage,
  type AccountSummary,
  type RbacApp,
  type Role,
} from '@/lib/accounts';
import { ApiError, type AppCode } from '@/lib/api';
import { RolesPanel } from './RolesPanel';

/**
 * Accounts and access: one row per JMK account, which applications it may open, and the
 * switches to change that.
 *
 * Access follows the person's profiles until an administrator decides; a decision is
 * shown with who made it. Switching an app off ends that app's sessions on their phones
 * at once, and any open website page of it stops working on its next request.
 */

const PAGE_SIZE = 25;

type Section = 'access' | 'roles';

function sectionFromUrl(): Section {
  if (typeof window === 'undefined') return 'access';
  return new URLSearchParams(window.location.search).get('section') === 'roles' ? 'roles' : 'access';
}

/** `?app=` on the roles page: which application's roles it opens on. */
function rolesAppFromUrl(): RbacApp {
  if (typeof window === 'undefined') return 'telecalling';
  const value = new URLSearchParams(window.location.search).get('app');
  return RBAC_APP_ORDER.includes(value as RbacApp) ? (value as RbacApp) : 'telecalling';
}

export function AccountsApp() {
  const { status, email, configError, handleUnauthorized, signOut } = useAdminSession();
  const access = useAdminAccess();
  const [section, setSection] = useState<Section>('access');
  const [rolesApp, setRolesApp] = useState<RbacApp>('telecalling');

  useEffect(() => {
    setSection(sectionFromUrl());
    setRolesApp(rolesAppFromUrl());
    const onPop = () => {
      setSection(sectionFromUrl());
      setRolesApp(rolesAppFromUrl());
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  /** From a person's detail: Roles & permissions, on that app, to make a custom role there. */
  const openRoles = (app: RbacApp) => {
    setRolesApp(app);
    setSection('roles');
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set('section', 'roles');
    url.searchParams.set('app', app);
    window.history.pushState({ section: 'roles' }, '', url);
  };

  // Someone who may manage roles but not access lands on the roles.
  useEffect(() => {
    if (access && section === 'access' && !access.canManageAccess && access.canManageRoles) setSection('roles');
  }, [access, section]);

  const go = (next: string) => {
    if (next !== 'access' && next !== 'roles') return;
    setSection(next);
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set('section', next);
    window.history.pushState({ section: next }, '', url);
  };

  if (status === 'checking') return <AdminSessionLoader />;

  if (status === 'unavailable') {
    return (
      <div className="admin-login">
        <div className="admin-login__card">
          <p className="eyebrow">JMK Global Holdings</p>
          <h1 style={{ fontSize: 'var(--text-2xl)' }}>Admin unavailable</h1>
          <div style={{ marginTop: '1.25rem' }}>
            <FormAlert variant="error">{configError}</FormAlert>
          </div>
        </div>
      </div>
    );
  }

  if (status !== 'signedIn') return null;

  return (
    <AdminShell
      area="accounts"
      activeKey={section}
      onNavigate={go}
      title={section === 'roles' ? 'Roles & permissions' : 'Accounts & access'}
      email={email}
      onSignOut={() => void signOut()}
    >
      {section === 'roles' ? (
        <RolesPanel key={rolesApp} initialApp={rolesApp} onUnauthorized={handleUnauthorized} />
      ) : (
        <AccountsPanel
          ownEmail={email}
          canManageRoles={access?.canManageRoles ?? false}
          onOpenRoles={openRoles}
          onUnauthorized={handleUnauthorized}
        />
      )}
    </AdminShell>
  );
}

function accessTag(account: AccountSummary, app: AppCode) {
  const access = account.access[app];
  if (account.status === 'disabled') return <Tag tone="bad">Account off</Tag>;
  return access.enabled ? <Tag tone="good">On</Tag> : <Tag tone={access.explicit ? 'bad' : 'neutral'}>Off</Tag>;
}

function AccountsPanel({
  ownEmail,
  canManageRoles,
  onOpenRoles,
  onUnauthorized,
}: {
  ownEmail: string | null;
  canManageRoles: boolean;
  onOpenRoles: (app: RbacApp) => void;
  onUnauthorized: () => void;
}) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | 'active' | 'disabled'>('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<AccountPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const abort = useRef<AbortController | null>(null);

  // The search box settles for 300 ms before it asks the server, and starts again at page 1.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(search.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  const load = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    setError(null);
    try {
      const result = await accountsApi.list(
        { q: query || undefined, status: statusFilter || undefined, page, pageSize: PAGE_SIZE },
        controller.signal,
      );
      setData(result);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') return;
      if (caught instanceof ApiError && caught.status === 401) return onUnauthorized();
      setError(caught instanceof ApiError ? caught.message : 'Could not load the accounts.');
    } finally {
      if (abort.current === controller) setLoading(false);
    }
  }, [query, statusFilter, page, onUnauthorized]);

  useEffect(() => {
    void load();
    return () => abort.current?.abort();
  }, [load]);

  const replace = (account: AccountSummary) =>
    setData((current) =>
      current ? { ...current, items: current.items.map((item) => (item.id === account.id ? account : item)) } : current,
    );

  const columns: Column<AccountSummary>[] = [
    {
      key: 'person',
      header: 'Person',
      render: (account) => (
        <CellStack primary={account.name} secondary={account.email}>
          {account.isRootAdmin ? <Tag tone="progress">Main administrator</Tag> : null}
        </CellStack>
      ),
    },
    ...APP_ORDER.map<Column<AccountSummary>>((app) => ({
      key: app,
      header: APP_LABELS[app],
      width: '10rem',
      render: (account) => accessTag(account, app),
    })),
    { key: 'last', header: 'Last sign-in', width: '9rem', render: (account) => <DateTimeCell value={account.lastLoginAt} /> },
    {
      key: 'actions',
      header: '',
      align: 'end',
      width: '7rem',
      render: (account) => (
        <button type="button" className="btn btn--outline btn--sm" onClick={() => setOpenId(account.id)}>
          Manage
        </button>
      ),
    },
  ];

  const totalPages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;
  const open = data?.items.find((item) => item.id === openId) ?? null;

  return (
    <>
      <p className="tc-muted" style={{ marginTop: 0, maxWidth: '46rem' }}>
        Everyone with a JMK account. Open someone with Manage to choose, app by app, whether they may open it and
        their role there. Switching an app off signs them out of it straight away.
      </p>

      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}
      {error ? <FormAlert variant="error">{error}</FormAlert> : null}

      <div className="admin-toolbar">
        <div className="admin-filters">
          <div className="field">
            <label className="field__label" htmlFor="accounts-search">
              Search
            </label>
            <input
              id="accounts-search"
              className="input"
              type="search"
              value={search}
              placeholder="Name, email or employee code"
              onChange={(event) => setSearch(event.target.value)}
              style={{ minWidth: '16rem' }}
            />
          </div>
          <div className="field">
            <label className="field__label" htmlFor="accounts-status">
              Account
            </label>
            <select
              id="accounts-status"
              className="input"
              value={statusFilter}
              onChange={(event) => {
                setStatusFilter(event.target.value as '' | 'active' | 'disabled');
                setPage(1);
              }}
            >
              <option value="">All</option>
              <option value="active">On</option>
              <option value="disabled">Switched off</option>
            </select>
          </div>
        </div>
      </div>

      {loading && !data ? (
        <TableSkeleton />
      ) : data && data.items.length === 0 ? (
        <EmptyPanel
          title="No accounts found"
          message={query || statusFilter ? 'Nobody matches these filters. Clear them to see everyone.' : 'Nobody has a JMK account yet.'}
          actionLabel={query || statusFilter ? 'Clear filters' : undefined}
          onAction={() => {
            setSearch('');
            setStatusFilter('');
          }}
        />
      ) : data ? (
        <>
          <DataTable
            columns={columns}
            rows={data.items}
            rowKey={(account) => account.id}
            minWidth="56rem"
            caption="JMK accounts and their access"
          />
          <Pager page={page} totalPages={totalPages} total={data.total} noun="account" busy={loading} onChange={setPage} />
        </>
      ) : null}

      {open ? (
        <AccountDialog
          account={open}
          canManageRoles={canManageRoles}
          isSelf={Boolean(ownEmail) && open.email.toLowerCase() === ownEmail!.toLowerCase()}
          onClose={() => setOpenId(null)}
          onChanged={(account, message) => {
            replace(account);
            setNotice(message);
          }}
          onOpenRoles={(app) => {
            setOpenId(null);
            onOpenRoles(app);
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </>
  );
}

function profileLine(account: AccountSummary): string[] {
  const lines: string[] = [];
  const { telecalling, hr, website } = account.profiles;
  if (telecalling) {
    lines.push(
      `Telecalling: ${telecalling.employeeCode}, ${telecalling.role}${
        telecalling.approvalStatus !== 'approved' ? ` (${telecalling.approvalStatus})` : telecalling.isActive ? '' : ' (deactivated)'
      }`,
    );
  }
  if (hr) {
    lines.push(
      `HR: ${hr.employeeCode}, ${hr.role.replace('_', ' ')}${
        hr.deleted ? ' (deleted)' : hr.approvalStatus !== 'approved' ? ` (${hr.approvalStatus})` : hr.isActive ? '' : ' (deactivated)'
      }`,
    );
  }
  if (website) lines.push(`Website: ${website.isActive ? 'can sign in' : 'switched off'}`);
  return lines;
}

function decisionText(account: AccountSummary, app: AppCode): string {
  const access = account.access[app];
  if (account.isRootAdmin) return 'Always on for the main administrator.';
  if (!access.explicit) return access.enabled ? 'On, from their profile.' : 'Off: no profile for this app.';
  const when = access.changedAt ? new Date(access.changedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  return `${access.enabled ? 'Switched on' : 'Switched off'}${access.changedBy ? ` by ${access.changedBy}` : ''}${when ? ` on ${when}` : ''}.`;
}

function AccountDialog({
  account,
  canManageRoles,
  isSelf,
  onClose,
  onChanged,
  onOpenRoles,
  onUnauthorized,
}: {
  account: AccountSummary;
  canManageRoles: boolean;
  isSelf: boolean;
  onClose: () => void;
  onChanged: (account: AccountSummary, message: string) => void;
  /** Opens Roles & permissions on one app's roles — to make a custom role there. */
  onOpenRoles: (app: RbacApp) => void;
  onUnauthorized: () => void;
}) {
  const dialogs = useDialogs();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const locked = isSelf || account.isRootAdmin;
  const firstName = account.name.split(' ')[0] ?? account.name;

  const run = async (key: string, action: () => Promise<{ account: AccountSummary; sessionsRevoked: number }>, message: (revoked: number) => string) => {
    setBusy(key);
    setError(null);
    try {
      const result = await action();
      onChanged(result.account, message(result.sessionsRevoked));
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onUnauthorized();
      setError(caught instanceof ApiError ? caught.message : 'That did not work. Please try again.');
    } finally {
      setBusy(null);
    }
  };

  const signedOut = (revoked: number) =>
    revoked > 0 ? ` They were signed out on ${revoked === 1 ? 'one device' : `${revoked} devices`}.` : '';

  const toggleApp = async (app: AppCode) => {
    const turningOff = account.access[app].enabled;
    if (turningOff) {
      const confirmed = await dialogs.confirm({
        title: `Switch off ${APP_LABELS[app]} for ${account.name}?`,
        message: `${firstName} is signed out of it straight away and cannot open it until it is switched back on. Their other apps are not affected.`,
        confirmLabel: 'Switch off',
        danger: true,
      });
      if (!confirmed) return;
    }
    await run(
      app,
      () => accountsApi.setAccess(account.id, app, !turningOff),
      (revoked) => `${APP_LABELS[app]} switched ${turningOff ? 'off' : 'on'} for ${account.name}.${turningOff ? signedOut(revoked) : ''}`,
    );
  };

  const toggleAccount = async () => {
    const turningOff = account.status === 'active';
    if (turningOff) {
      const confirmed = await dialogs.confirm({
        title: `Switch off ${account.name}'s JMK account?`,
        message: `${firstName} is signed out everywhere — the website and both phone apps — and cannot sign in to any JMK app until it is switched back on.`,
        confirmLabel: 'Switch off account',
        danger: true,
      });
      if (!confirmed) return;
    }
    await run(
      'status',
      () => accountsApi.setStatus(account.id, !turningOff),
      (revoked) => `${account.name}'s account switched ${turningOff ? 'off' : 'on'}.${turningOff ? signedOut(revoked) : ''}`,
    );
  };

  const signOutEverywhere = async () => {
    const confirmed = await dialogs.confirm({
      title: `Sign ${account.name} out everywhere?`,
      message: `${firstName} is signed out of the website and both phone apps, and signs in again with their password. Nothing else changes.`,
      confirmLabel: 'Sign out everywhere',
    });
    if (!confirmed) return;
    await run('signout', () => accountsApi.signOutEverywhere(account.id), (revoked) => `${account.name} was signed out everywhere.${signedOut(revoked)}`);
  };

  return (
    <Dialog open onClose={onClose} title={account.name} className="tc-dialog">
      <div className="tc-dialog__head">
        <p className="tc-dialog__eyebrow">JMK account</p>
        <h2 className="tc-dialog__title">{account.name}</h2>
        <p className="tc-dialog__sub">{account.email}</p>
      </div>

      <div className="tc-dialog__body">
        {error ? <FormAlert variant="error">{error}</FormAlert> : null}
        {isSelf ? <FormAlert variant="info">This is your own account. Another administrator can change it.</FormAlert> : null}

        <section className="tc-dialog__section" aria-labelledby="acc-profiles">
          <h3 className="tc-dialog__section-title" id="acc-profiles">
            Profiles
          </h3>
          {profileLine(account).length > 0 ? (
            <ul className="acc-lines">
              {profileLine(account).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : (
            <p className="tc-muted">No profile in any app.</p>
          )}
        </section>

        <ApplicationsSection
          account={account}
          canManageRoles={canManageRoles}
          accessBusy={busy}
          accessLocked={locked}
          rolesLocked={isSelf}
          onToggle={(app) => void toggleApp(app)}
          onOpenRoles={onOpenRoles}
          onUnauthorized={onUnauthorized}
        />

        <section className="tc-dialog__section" aria-labelledby="acc-account">
          <h3 className="tc-dialog__section-title" id="acc-account">
            Account
          </h3>
          <div className="acc-actions">
            <button type="button" className="btn btn--outline btn--sm" disabled={busy !== null || isSelf} onClick={() => void signOutEverywhere()}>
              {busy === 'signout' ? 'Signing out…' : 'Sign out everywhere'}
            </button>
            <button
              type="button"
              className={`btn btn--sm ${account.status === 'active' ? 'btn--danger' : 'btn--primary'}`}
              disabled={busy !== null || locked}
              onClick={() => void toggleAccount()}
            >
              {busy === 'status' ? 'Saving…' : account.status === 'active' ? 'Switch off account' : 'Switch account back on'}
            </button>
          </div>
        </section>
      </div>

      <div className="tc-dialog__foot">
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>
  );
}

/**
 * THE PERSON, APP BY APP: one card per application — may they open it, and if so, what may
 * they do there (their roles). Then Administration, which is not an app but has roles of
 * its own (managing accounts and roles).
 *
 * Access and roles used to be two separate lists, so the role a person had in an app they
 * could not even open sat in a different part of the dialog from the switch that decided it.
 *
 * Roles: the ones their profiles give them ("from their profile"), or the ones an
 * administrator chose. Choosing replaces that for the app; "Use default" goes back to it.
 * A role is built in (the usual levels) or a custom one; custom roles are made under Roles &
 * permissions, which "New custom role" opens on that app. Nobody changes their own roles.
 */
function ApplicationsSection({
  account,
  canManageRoles,
  accessBusy,
  accessLocked,
  rolesLocked,
  onToggle,
  onOpenRoles,
  onUnauthorized,
}: {
  account: AccountSummary;
  canManageRoles: boolean;
  /** Which access switch is saving, if any. */
  accessBusy: string | null;
  /** The main administrator's access, and one's own, cannot be switched. */
  accessLocked: boolean;
  rolesLocked: boolean;
  onToggle: (app: AppCode) => void;
  onOpenRoles: (app: RbacApp) => void;
  onUnauthorized: () => void;
}) {
  const [current, setCurrent] = useState<AccountAppRoles[] | null>(null);
  const [roles, setRoles] = useState<Role[]>([]);
  const [editing, setEditing] = useState<RbacApp | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!canManageRoles) return;
    const controller = new AbortController();
    Promise.all([accountsApi.roles(account.id, controller.signal), rolesApi.list(controller.signal)])
      .then(([assigned, all]) => {
        setCurrent(assigned);
        setRoles(all);
      })
      .catch((caught: unknown) => {
        if (caught instanceof DOMException && caught.name === 'AbortError') return;
        if (caught instanceof ApiError && caught.status === 401) return onUnauthorized();
        setError(caught instanceof ApiError ? caught.message : 'Could not load their roles.');
      });
    return () => controller.abort();
  }, [account.id, canManageRoles, onUnauthorized]);

  const save = async (app: RbacApp, roleIds: number[] | null) => {
    setBusy(true);
    setError(null);
    try {
      const result = await accountsApi.setRoles(account.id, app, roleIds);
      setCurrent((list) => (list ? list.map((entry) => (entry.app === app ? result : entry)) : list));
      setEditing(null);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) return onUnauthorized();
      setError(caught instanceof ApiError ? caught.message : 'Could not save their roles.');
    } finally {
      setBusy(false);
    }
  };

  const togglePicked = (id: number) =>
    setPicked((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  /** One app's roles: what they hold, or the picker. */
  const rolesFor = (app: RbacApp) => {
    if (current === null) return <p className="tc-muted acc-roles__loading">Loading roles…</p>;
    const entry = current.find((item) => item.app === app);
    const options = roles.filter((role) => role.app === app && role.isActive);
    const builtIn = options.filter((role) => role.isSystem);
    const custom = options.filter((role) => !role.isSystem);
    const held = (entry?.roleIds ?? [])
      .map((id) => roles.find((role) => role.id === id))
      .filter((role): role is Role => Boolean(role));

    if (editing === app) {
      const group = (title: string, list: Role[], empty: string) => (
        <fieldset className="acc-roles__group">
          <legend>{title}</legend>
          {list.length === 0 ? (
            <p className="tc-muted">{empty}</p>
          ) : (
            list.map((role) => (
              <label key={role.id} className="roles-check">
                <input type="checkbox" checked={picked.has(role.id)} onChange={() => togglePicked(role.id)} />
                <span>
                  {role.name}
                  {role.description ? <small className="acc-roles__hint">{role.description}</small> : null}
                </span>
              </label>
            ))
          )}
        </fieldset>
      );
      return (
        <div className="acc-roles acc-roles--editing">
          {group('Built-in roles', builtIn, 'None.')}
          {group('Custom roles', custom, 'No custom roles in this app yet.')}
          <div className="acc-actions">
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={busy || picked.size === 0}
              onClick={() => void save(app, [...picked])}
            >
              {busy ? 'Saving…' : 'Save roles'}
            </button>
            {entry?.explicit ? (
              <button type="button" className="btn btn--outline btn--sm" disabled={busy} onClick={() => void save(app, null)}>
                Use the role from their profile
              </button>
            ) : null}
            <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="acc-roles">
        <p className="acc-roles__label">
          {held.length === 1 ? 'Role' : 'Roles'}{' '}
          {entry?.explicit ? <Tag tone="progress">Chosen here</Tag> : <Tag tone="neutral">From their profile</Tag>}
        </p>
        <div className="acc-roles__chips">
          {held.length > 0 ? (
            held.map((role) => (
              <span key={role.id} className="acc-role-chip">
                {role.name}
                <span className="acc-role-chip__kind">{role.isSystem ? 'Built-in' : 'Custom'}</span>
              </span>
            ))
          ) : (
            <span className="tc-muted">No role — they can open it, but do nothing there.</span>
          )}
        </div>
        <div className="acc-actions">
          <button
            type="button"
            className="btn btn--outline btn--sm"
            disabled={rolesLocked || busy || options.length === 0}
            onClick={() => {
              setPicked(new Set(entry?.roleIds ?? []));
              setEditing(app);
            }}
          >
            Change role
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => onOpenRoles(app)}>
            New custom role
          </button>
        </div>
      </div>
    );
  };

  return (
    <section className="tc-dialog__section" aria-labelledby="acc-apps">
      <h3 className="tc-dialog__section-title" id="acc-apps">
        Applications
      </h3>
      <p className="acc-app__note acc-apps__help">
        Switch an app on, then choose what they may do there: a built-in role, or a custom one.
      </p>
      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      <ul className="acc-apps">
        {APP_ORDER.map((app) => {
          const enabled = account.access[app].enabled && account.status === 'active';
          return (
            <li key={app} className="acc-app acc-app--card">
              <div className="acc-app__head">
                <div>
                  <p className="acc-app__name">
                    {APP_LABELS[app]} {accessTag(account, app)}
                  </p>
                  <p className="acc-app__note">{decisionText(account, app)}</p>
                </div>
                <button
                  type="button"
                  className={`btn btn--sm ${account.access[app].enabled ? 'btn--outline' : 'btn--primary'}`}
                  disabled={accessBusy !== null || accessLocked || account.status === 'disabled'}
                  onClick={() => onToggle(app)}
                >
                  {accessBusy === app ? 'Saving…' : account.access[app].enabled ? 'Switch off' : 'Switch on'}
                </button>
              </div>
              {canManageRoles ? (
                enabled ? (
                  rolesFor(app)
                ) : (
                  <p className="acc-app__note acc-roles__off">Switch it on to choose their role in {APP_LABELS[app]}.</p>
                )
              ) : null}
            </li>
          );
        })}

        {canManageRoles ? (
          <li className="acc-app acc-app--card">
            <div className="acc-app__head">
              <div>
                <p className="acc-app__name">{RBAC_APP_LABELS.platform}</p>
                <p className="acc-app__note">Managing accounts, app access and roles across every app.</p>
              </div>
            </div>
            {rolesFor('platform')}
          </li>
        ) : null}
      </ul>
    </section>
  );
}
