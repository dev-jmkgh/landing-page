'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Icon, type IconName } from '@/components/ui/Icon';
import type { AppCode, LauncherApp } from '@/lib/api';
import { BASE_PATH } from '@/lib/paths';

/**
 * The app switcher: a grid button in the title bar that lists the JMK applications the
 * signed-in person can open, each opening in a new tab.
 *
 * The list comes from the server (`/admin/auth/session`), which checks access the same
 * way every request does — so an application switched off for this person is not offered,
 * and an old tab of it is refused anyway. The new tab shares this tab's session: same
 * site, same sign-in cookie. Nothing about the session goes in the URL.
 *
 * My HR is listed first for anyone with an HR profile or approvals: it is not an
 * application they are given but their own pages, so it is added here rather than by the
 * server's list.
 */

type LauncherCode = AppCode | 'me';
type LauncherEntry = Omit<LauncherApp, 'code'> & { code: LauncherCode };

const FALLBACK_ICONS: Record<LauncherCode, IconName> = {
  me: 'users',
  hrm: 'award',
  telecalling: 'phone',
  enquiries: 'inbox',
};

const MY_HR: LauncherEntry = {
  code: 'me',
  name: 'My HR',
  description: 'Your attendance, leave, requests and payslips',
  path: '/admin/me/',
  icon: null,
};

const KNOWN_ICONS = new Set<string>(['award', 'phone', 'inbox', 'users', 'chart', 'shield', 'briefcase', 'building']);

function iconFor(app: LauncherEntry): IconName {
  return app.icon && KNOWN_ICONS.has(app.icon) ? (app.icon as IconName) : FALLBACK_ICONS[app.code];
}

export function AppLauncher({
  apps,
  current,
  myHr = false,
}: {
  apps: LauncherApp[];
  current: LauncherCode | null;
  /** List My HR: they have an HR profile, or approvals. */
  myHr?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const entries: LauncherEntry[] = myHr ? [MY_HR, ...apps] : apps;

  // Closes on Escape and on a click anywhere else, like any menu.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const onClick = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onClick);
    };
  }, [open]);

  return (
    <div className="app-launcher" ref={rootRef}>
      <button
        type="button"
        className="app-launcher__button"
        aria-label="JMK apps"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="apps" size={20} />
      </button>

      {open ? (
        <div className="app-launcher__panel" id={panelId} role="menu" aria-label="JMK apps">
          <p className="app-launcher__title">Your JMK apps</p>
          {entries.length === 0 ? (
            <p className="app-launcher__empty">You have no apps to open here.</p>
          ) : (
            <ul className="app-launcher__list">
              {entries.map((app) => (
                <li key={app.code}>
                  <a
                    className="app-launcher__app"
                    role="menuitem"
                    href={`${BASE_PATH}${app.path}`}
                    target="_blank"
                    rel="noopener"
                    aria-current={app.code === current ? 'page' : undefined}
                    onClick={() => setOpen(false)}
                  >
                    <span className="app-launcher__icon" aria-hidden="true">
                      <Icon name={iconFor(app)} size={22} />
                    </span>
                    <span className="app-launcher__name">{app.name}</span>
                    {app.description ? <span className="app-launcher__desc">{app.description}</span> : null}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
