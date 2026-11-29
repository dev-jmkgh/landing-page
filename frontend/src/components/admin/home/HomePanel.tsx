'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AREAS, canOpenArea, canOpenSection, type AdminArea } from '@/components/admin/AdminNav';
import {
  HR_APPROVALS_PATH,
  hasHrOffice,
  isApprover,
  refreshApprovalsPending,
  useAdminAccess,
  type AdminAccess,
} from '@/components/admin/useAdminSession';
import { Icon, type IconName } from '@/components/ui/Icon';
import { ApiError, adminApi } from '@/lib/api';
import { hrReportsApi, type HrAdminDashboard } from '@/lib/hrReports';
import { hrRequestsApi } from '@/lib/hrRequests';
import { telecallingApi, type AdminDashboard } from '@/lib/telecalling';
import { AREA_META, AREA_ORDER } from './areas';
import { NowCarousel, type NowSlide } from './NowCarousel';
import { readUsage } from './usage';

/**
 * The admin Home: a greeting, what needs the person now (a carousel of live counts), the
 * pages they use most, and their apps.
 *
 * The counts come from each app's own figures — one request per app, only for the apps
 * and pages the person may open, in parallel. A figure that cannot be fetched is simply
 * not shown; Home never blocks on one app being slow or down.
 */

type Area = Exclude<AdminArea, 'home'>;

type NowData = {
  telecalling: AdminDashboard | null;
  hr: HrAdminDashboard | null;
  hrRequests: { open: number; inProgress: number } | null;
  enquiries: number | null;
  applications: number | null;
};

const EMPTY: NowData = { telecalling: null, hr: null, hrRequests: null, enquiries: null, applications: null };

const has = (access: AdminAccess, code: string) => access.permissions.has(code);
const opens = (access: AdminAccess, app: string) => access.apps.some((entry) => entry.code === app);

/** The figures Home needs, fetched once per visit (and on Refresh). */
function useNowData(access: AdminAccess | null, onUnauthorized: () => void) {
  const [data, setData] = useState<NowData>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [stamp, setStamp] = useState(0);

  const ready = access !== null;
  useEffect(() => {
    if (!ready || !access) return;
    const controller = new AbortController();
    const { signal } = controller;
    // A failure leaves that figure out; a lost session sends them to sign in.
    const soft = <T,>(promise: Promise<T>): Promise<T | null> =>
      promise.catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) onUnauthorized();
        return null;
      });
    setLoading(true);
    Promise.all([
      // No range: the lead counts are then all of them; follow-ups are live either way.
      opens(access, 'telecalling') && has(access, 'telecalling.dashboard.view')
        ? soft(telecallingApi.dashboard({}, signal))
        : null,
      opens(access, 'hrm') && has(access, 'hrm.dashboard.view') ? soft(hrReportsApi.dashboard(undefined, signal)) : null,
      opens(access, 'hrm') && has(access, 'hrm.requests.view') ? soft(hrRequestsApi.counts(signal)) : null,
      opens(access, 'enquiries') && has(access, 'enquiries.enquiries.view')
        ? soft(adminApi.listEnquiries({ status: 'new', pageSize: 1 }, signal).then((page) => page.total))
        : null,
      opens(access, 'enquiries') && has(access, 'enquiries.applications.view')
        ? soft(adminApi.listApplications({ status: 'new', pageSize: 1 }, signal).then((page) => page.total))
        : null,
    ]).then(([telecalling, hr, hrRequests, enquiries, applications]) => {
      if (signal.aborted) return;
      setData({ telecalling, hr, hrRequests, enquiries, applications });
      setLoading(false);
    });
    return () => controller.abort();
    // `access` changes as the approvals count arrives; the figures only need it once known.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, stamp, onUnauthorized]);

  const reload = useCallback(() => {
    setStamp((value) => value + 1);
    void refreshApprovalsPending();
  }, []);

  return { data, loading, reload };
}

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString('en-IN')} ${count === 1 ? one : many}`;

/** The cards, in the order they matter: urgent first, then what is waiting, then what is clear. */
function buildSlides(access: AdminAccess, data: NowData): NowSlide[] {
  const slides: NowSlide[] = [];

  if (isApprover(access) && access.approvalsPending !== null) {
    const office = hasHrOffice(access);
    slides.push({
      id: 'approvals',
      area: office ? 'hr' : 'me',
      icon: 'check',
      value: access.approvalsPending,
      label: 'Approvals waiting for you',
      detail: 'Leave, permission, corrections and requests for your decision.',
      href: office ? HR_APPROVALS_PATH : '/admin/me/?section=approvals',
      cta: 'Open approvals',
    });
  }

  const t = data.telecalling;
  if (t) {
    slides.push({
      id: 'followups',
      area: 'telecalling',
      icon: 'clock',
      value: t.followUps.today + t.followUps.overdue,
      label: 'Follow-ups due',
      detail:
        t.followUps.overdue > 0
          ? `${plural(t.followUps.overdue, 'overdue', 'overdue')} · ${plural(t.followUps.today, 'due today', 'due today')}`
          : `${plural(t.followUps.today, 'due today', 'due today')}`,
      href: `/admin/telecalling/?section=followups&scope=${t.followUps.overdue > 0 ? 'overdue' : 'today'}`,
      cta: t.followUps.overdue > 0 ? 'See overdue follow-ups' : 'See today’s follow-ups',
      urgent: t.followUps.overdue > 0,
    });
    slides.push({
      id: 'unassigned',
      area: 'telecalling',
      icon: 'target',
      value: t.leads.unassigned,
      label: 'Leads waiting for a caller',
      detail: 'Not given to anyone in the calling team yet.',
      href: '/admin/telecalling/?section=leads&assignedTo=unassigned',
      cta: 'Assign leads',
    });
    if (t.pendingRegistrations > 0) {
      slides.push({
        id: 'tc-signups',
        area: 'telecalling',
        icon: 'users',
        value: t.pendingRegistrations,
        label: 'Telecaller sign-ups to approve',
        detail: 'They cannot use the app until someone approves them.',
        href: '/admin/telecalling/?section=employees&approval=pending',
        cta: 'Review sign-ups',
        urgent: true,
      });
    }
  }

  const h = data.hr;
  if (h && h.isToday && !h.today.holiday) {
    slides.push({
      id: 'not-in',
      area: 'hr',
      icon: 'clock',
      value: h.today.notYetIn,
      label: 'Not checked in yet today',
      detail: `${plural(h.today.present, 'present', 'present')} · ${plural(h.today.onLeave, 'on leave', 'on leave')} · ${plural(
        h.today.wfh,
        'working from home',
        'working from home',
      )}`,
      href: '/admin/hr/?section=dashboard',
      cta: 'Open today’s attendance',
    });
  }
  if (h && (h.pending.registrations > 0 || h.pending.regularisations > 0)) {
    slides.push({
      id: 'hr-waiting',
      area: 'hr',
      icon: 'file',
      value: h.pending.registrations + h.pending.regularisations,
      label: 'Sign-ups and corrections waiting',
      detail: `${plural(h.pending.registrations, 'sign-up')} · ${plural(h.pending.regularisations, 'attendance correction')}`,
      href: h.pending.registrations > 0 ? '/admin/hr/?section=people&peopleTab=pending' : '/admin/hr/?section=corrections',
      cta: h.pending.registrations > 0 ? 'Review sign-ups' : 'Review corrections',
      urgent: h.pending.registrations > 0,
    });
  }

  if (data.hrRequests) {
    const { open, inProgress } = data.hrRequests;
    slides.push({
      id: 'hr-requests',
      area: 'hr',
      icon: 'inbox',
      value: open + inProgress,
      label: 'HR requests to answer',
      detail: `${plural(open, 'new one', 'new ones')} · ${plural(inProgress, 'in progress', 'in progress')}`,
      href: '/admin/hr/?section=requests',
      cta: 'Open requests',
    });
  }

  if (data.enquiries !== null) {
    slides.push({
      id: 'enquiries',
      area: 'records',
      icon: 'mail',
      value: data.enquiries,
      label: 'New website enquiries',
      detail: 'People who wrote in through the website and have not been contacted yet.',
      href: '/admin/enquiries/?tab=enquiries',
      cta: 'Open enquiries',
    });
  }
  if (data.applications !== null) {
    slides.push({
      id: 'applications',
      area: 'records',
      icon: 'briefcase',
      value: data.applications,
      label: 'New job applications',
      detail: 'Applications from the careers page nobody has looked at yet.',
      href: '/admin/enquiries/?tab=applications',
      cta: 'Open applications',
    });
  }

  const rank = (slide: NowSlide) => (slide.value === 0 ? 2 : slide.urgent ? 0 : 1);
  return slides.map((slide, order) => ({ slide, order })).sort((a, b) => rank(a.slide) - rank(b.slide) || a.order - b.order).map(({ slide }) => slide);
}

/* -------------------------------------------------------------------------- */
/* Frequently used                                                             */
/* -------------------------------------------------------------------------- */

type Shortcut = { id: string; area: Area; label: string; icon: IconName; href: string; count: number | null };

/** What to offer before this browser has a history: the everyday pages, as far as they may open them. */
const DEFAULT_SHORTCUTS = [
  'hr:approvals',
  'telecalling:followups',
  'telecalling:leads',
  'hr:requests',
  'hr:attendance',
  'hr:leave',
  'telecalling:calls',
  'records:enquiries',
  'hr:people',
  'telecalling:dashboard',
  'accounts:access',
  'hr:dashboard',
  'me:leave',
  'me:requests',
];

const MAX_SHORTCUTS = 8;

function buildShortcuts(access: AdminAccess): Shortcut[] {
  const all = new Map<string, Shortcut>();
  for (const group of AREAS) {
    if (!canOpenArea(group.area, access)) continue;
    for (const item of group.items) {
      if (!canOpenSection(group.area, item.key, access)) continue;
      const id = `${group.area}:${item.key}`;
      all.set(id, {
        id,
        area: group.area as Area,
        label: item.label,
        icon: item.icon,
        href: `${group.path}?${item.param}=${item.key}`,
        count: item.count ? (item.count(access) ?? null) : null,
      });
    }
  }

  const usage = readUsage();
  const used = Object.entries(usage)
    .filter(([id]) => all.has(id))
    .sort((a, b) => b[1].count - a[1].count || b[1].last - a[1].last)
    .map(([id]) => all.get(id)!);
  const picked = used.slice(0, MAX_SHORTCUTS);
  for (const id of DEFAULT_SHORTCUTS) {
    if (picked.length >= MAX_SHORTCUTS) break;
    const shortcut = all.get(id);
    if (shortcut && !picked.some((entry) => entry.id === id)) picked.push(shortcut);
  }
  return picked;
}

/* -------------------------------------------------------------------------- */
/* The page                                                                    */
/* -------------------------------------------------------------------------- */

function greeting(): string {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Asia/Kolkata' }).format(new Date()));
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

/** "Bibin" from their HR profile, else from the first part of their email. */
function firstName(access: AdminAccess | null, email: string | null): string | null {
  const name = access?.selfService.hr?.name?.trim();
  if (name) return name.split(/\s+/)[0] ?? null;
  const local = email?.split('@')[0]?.split(/[._\-+0-9]/).find((part) => /^[a-z]{2,}$/i.test(part));
  return local ? local.charAt(0).toUpperCase() + local.slice(1).toLowerCase() : null;
}

export function HomePanel({ email, onUnauthorized }: { email: string | null; onUnauthorized: () => void }) {
  const access = useAdminAccess();
  const { data, loading, reload } = useNowData(access, onUnauthorized);
  // Read after mount: usage lives in this browser's storage, which a static page has not got at build time.
  const [shortcuts, setShortcuts] = useState<Shortcut[]>([]);
  useEffect(() => {
    if (access) setShortcuts(buildShortcuts(access));
  }, [access]);

  const slides = useMemo(() => (access ? buildSlides(access, data) : []), [access, data]);
  const apps = access ? AREA_ORDER.filter((area) => canOpenArea(area, access)) : [];
  const name = firstName(access, email);
  const [today, setToday] = useState('');
  const [hello, setHello] = useState('Hello');
  useEffect(() => {
    setToday(
      new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(
        new Date(),
      ),
    );
    setHello(greeting());
  }, []);

  const waiting = slides.filter((slide) => slide.value > 0).length;

  return (
    <div className="home">
      <header className="home-hero">
        <div className="home-hero__text">
          <p className="home-hero__date">{today}</p>
          <h2 className="home-hero__title">
            {hello}
            {name ? `, ${name}` : ''}
          </h2>
          <p className="home-hero__lede">
            {loading
              ? 'Gathering what needs you…'
              : waiting === 0
                ? 'Nothing is waiting for you right now.'
                : `${plural(waiting, 'thing needs', 'things need')} your attention today.`}
          </p>
        </div>
        <button type="button" className="home-hero__refresh" onClick={reload} disabled={loading}>
          <Icon name="refresh" size={16} />
          Refresh
        </button>
      </header>

      <NowCarousel slides={slides} loading={loading} />

      {shortcuts.length > 0 ? (
        <section className="home-section" aria-labelledby="home-frequent">
          <div className="home-section__head">
            <h2 className="home-section__title" id="home-frequent">
              Frequently used
            </h2>
            <p className="home-section__sub">The pages you open most, on this computer.</p>
          </div>
          <ul className="home-shortcuts">
            {shortcuts.map((shortcut) => (
              <li key={shortcut.id}>
                <Link className="home-shortcut" href={shortcut.href} data-area={shortcut.area}>
                  <span className="home-shortcut__icon" aria-hidden="true">
                    <Icon name={shortcut.icon} size={20} />
                  </span>
                  <span className="home-shortcut__text">
                    <span className="home-shortcut__label">{shortcut.label}</span>
                    <span className="home-shortcut__app">{AREA_META[shortcut.area].title}</span>
                  </span>
                  {shortcut.count ? (
                    <span className="home-shortcut__count">
                      {shortcut.count}
                      <span className="sr-only"> waiting</span>
                    </span>
                  ) : (
                    <Icon name="arrowUpRight" size={16} className="home-shortcut__go" />
                  )}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {apps.length > 0 ? (
        <section className="home-section" aria-labelledby="home-apps">
          <div className="home-section__head">
            <h2 className="home-section__title" id="home-apps">
              Your apps
            </h2>
          </div>
          <ul className="home-apps">
            {apps.map((area) => {
              const group = AREAS.find((entry) => entry.area === area);
              if (!group || !access) return null;
              const links = group.items.filter((item) => canOpenSection(area, item.key, access)).slice(0, 4);
              const meta = AREA_META[area];
              return (
                <li key={area} className="home-app" data-area={area}>
                  <Link className="home-app__head" href={links[0] ? `${group.path}?${links[0].param}=${links[0].key}` : group.path}>
                    <span className="home-app__icon" aria-hidden="true">
                      <Icon name={meta.icon} size={22} />
                    </span>
                    <span>
                      <span className="home-app__title">{meta.title}</span>
                      <span className="home-app__blurb">{meta.blurb}</span>
                    </span>
                  </Link>
                  {links.length > 0 ? (
                    <ul className="home-app__links">
                      {links.map((item) => (
                        <li key={item.key}>
                          <Link href={`${group.path}?${item.param}=${item.key}`} className="home-app__link">
                            <Icon name={item.icon} size={15} />
                            {item.label}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
