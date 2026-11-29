'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { BASE_PATH } from '@/lib/paths';
import {
  DECISION_LABELS,
  DECISION_TONE,
  REQUEST_STATUS_LABELS,
  REQUEST_STATUS_TONE,
  fileLinkUrl,
  newClientKey,
  type CreatedVia,
  type FileLink,
  type HrRequestStatus,
  type LeaveStatus,
} from '@/lib/selfService';
import { isAbort, readFailure } from '../hr/leave/shared';
import { Tag } from '../telecalling/shared';

/**
 * Pieces shared by the My HR pages: the section switch, the load-a-thing hook, the
 * submission key, status tags and the "Added by" line.
 */

export { HrDialog, isAbort, readFailure, readUrlEnum, readUrlId, readUrlParam, useUrlParam } from '../hr/leave/shared';

/* -------------------------------------------------------------------------- */
/* Sections                                                                    */
/* -------------------------------------------------------------------------- */

export const MY_HR_PATH = '/admin/me/';

export const MY_SECTIONS = [
  'home',
  'attendance',
  'leave',
  'permission',
  'requests',
  'payslips',
  'documents',
  'notifications',
  'approvals',
] as const;
export type MySection = (typeof MY_SECTIONS)[number];

export function isMySection(value: string | null): value is MySection {
  return value !== null && (MY_SECTIONS as readonly string[]).includes(value);
}

/** Extra address parameters for a section: `{ leave: '12' }` opens that request. */
export type SectionParams = Record<string, string>;

type MyHrNav = { go: (section: MySection, params?: SectionParams) => void };

const NavContext = createContext<MyHrNav | null>(null);

export const MyHrNavProvider = NavContext.Provider;

export function useMyHrNav(): MyHrNav {
  const nav = useContext(NavContext);
  if (!nav) throw new Error('useMyHrNav() needs MyHrApp above it.');
  return nav;
}

export function sectionHref(section: MySection, params?: SectionParams): string {
  const search = new URLSearchParams({ section, ...params });
  return `${BASE_PATH}${MY_HR_PATH}?${search.toString()}`;
}

/**
 * `href` and `onClick` for a link to another My HR section: a real link (Ctrl-click opens
 * a new tab, the address is copyable), and a plain click switches section in place.
 */
export function useSectionLink(): (
  section: MySection,
  params?: SectionParams,
) => { href: string; onClick: (event: MouseEvent<HTMLAnchorElement>) => void } {
  const { go } = useMyHrNav();
  return useCallback(
    (section, params) => ({
      href: sectionHref(section, params),
      onClick: (event: MouseEvent<HTMLAnchorElement>) => {
        if (event.defaultPrevented || event.button !== 0) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        go(section, params);
      },
    }),
    [go],
  );
}

export function SectionLink({
  section,
  params,
  className,
  children,
}: {
  section: MySection;
  params?: SectionParams;
  className?: string;
  children: ReactNode;
}) {
  const link = useSectionLink();
  return (
    <a className={className} {...link(section, params)}>
      {children}
    </a>
  );
}

/* -------------------------------------------------------------------------- */
/* Loading                                                                     */
/* -------------------------------------------------------------------------- */

export type Loaded<T> = {
  data: T | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
  /** Replaces the data in place, after a write answered with the new record. */
  setData: (update: (current: T | null) => T | null) => void;
};

/**
 * Runs `loader` (a `useCallback` whose dependencies are what it fetches) and again
 * whenever it changes or `reload` is called. The previous request is aborted, the previous
 * data stays on screen while the next loads, and a signed-out session is handed over.
 */
export function useLoad<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  onUnauthorized: () => void,
  fallback: string,
): Loaded<T> {
  const [data, setDataState] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    loader(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setDataState(result);
        setLoading(false);
      })
      .catch((caught: unknown) => {
        if (isAbort(caught) || controller.signal.aborted) return;
        setError(readFailure(caught, onUnauthorized, fallback));
        setLoading(false);
      });
    return () => controller.abort();
  }, [loader, tick, onUnauthorized, fallback]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  const setData = useCallback((update: (current: T | null) => T | null) => setDataState(update), []);

  return { data, loading, error, reload, setData };
}

/** A load failure with a way to try again. */
export function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="mhr-load-error">
      <FormAlert variant="error">{message}</FormAlert>
      <button type="button" className="btn btn--outline btn--sm" onClick={onRetry}>
        <Icon name="refresh" size={15} />
        Try again
      </button>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Submissions                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The client key for a submission: one key per attempt, reused when the same content is
 * sent again (a retry after a lost answer), and a new one once anything is changed. The
 * server answers a repeated key with the request it already has, never a second one.
 */
export function useAttemptKey(): { keyFor: (content: unknown) => string; done: () => void } {
  const attempt = useRef<{ key: string; signature: string } | null>(null);
  return useMemo(
    () => ({
      keyFor(content: unknown) {
        const signature = JSON.stringify(content);
        if (!attempt.current || attempt.current.signature !== signature) {
          attempt.current = { key: newClientKey(), signature };
        }
        return attempt.current.key;
      },
      done() {
        attempt.current = null;
      },
    }),
    [],
  );
}

/**
 * Downloads a file the server made a link for. The file is sent as a download, so the
 * page stays where it is.
 */
export function openFileLink(link: FileLink): void {
  window.location.assign(fileLinkUrl(link.path));
}

/* -------------------------------------------------------------------------- */
/* Small pieces                                                                */
/* -------------------------------------------------------------------------- */

export function DecisionTag({ status }: { status: LeaveStatus }) {
  return <Tag tone={DECISION_TONE[status]}>{DECISION_LABELS[status]}</Tag>;
}

export function RequestStatusTag({ status }: { status: HrRequestStatus }) {
  return <Tag tone={REQUEST_STATUS_TONE[status]}>{REQUEST_STATUS_LABELS[status]}</Tag>;
}

/** "Added by Asha" on something HR raised for the employee; nothing on their own. */
export function AddedBy({ via, name }: { via: CreatedVia | undefined; name: string | null | undefined }) {
  if (via !== 'on_behalf') return null;
  return (
    <span className="hrl-added-by">
      <Icon name="users" size={13} />
      Added by {name || 'HR'}
    </span>
  );
}

/** A `HH:MM` company time as "9:30 am". */
export function clockText(value: string): string {
  const match = /^(\d{1,2}):(\d{2})/.exec(value);
  if (!match) return value;
  const hours = Number(match[1]);
  const hour = hours % 12 === 0 ? 12 : hours % 12;
  return `${hour}:${match[2]} ${hours < 12 ? 'am' : 'pm'}`;
}

/** "10:00 am – 12:00 pm". */
export function slotText(startTime: string, endTime: string): string {
  return `${clockText(startTime)} – ${clockText(endTime)}`;
}

/** "Approved by Asha on 03 Dec 2026", or the cancellation, or null while it waits. */
export function decisionLine(
  request: { status: LeaveStatus; reviewerName: string | null; reviewedAt: string | null; cancelledAt?: string | null },
  formatInstant: (iso: string) => string,
): string | null {
  if (request.status === 'cancelled') {
    return request.cancelledAt ? `Cancelled on ${formatInstant(request.cancelledAt)}` : 'Cancelled';
  }
  if (request.status === 'pending') return null;
  const verb = request.status === 'approved' ? 'Approved' : 'Declined';
  const who = request.reviewerName ? ` by ${request.reviewerName}` : '';
  const when = request.reviewedAt ? ` on ${formatInstant(request.reviewedAt)}` : '';
  return `${verb}${who}${when}`;
}

/** A status filter as a row of buttons, for the lists. */
export function StatusFilter<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (next: T) => void;
}) {
  return (
    <div className="tc-segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className="tc-segmented__button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** The detail view's head: back to the list, the title, and its tags. */
export function DetailHead({
  backLabel,
  onBack,
  eyebrow,
  title,
  tags,
  actions,
}: {
  backLabel: string;
  onBack: () => void;
  eyebrow?: string;
  title: string;
  tags?: ReactNode;
  actions?: ReactNode;
}) {
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  // Focus lands on the heading when the detail opens, so a keyboard or screen-reader user
  // starts reading it rather than at the top of the page.
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <div className="hrl-detail__head">
      <button type="button" className="btn btn--ghost btn--sm hrl-detail__back" onClick={onBack}>
        <Icon name="arrowLeft" size={15} />
        {backLabel}
      </button>
      <div className="hrl-detail__identity">
        {eyebrow ? <p className="tc-dialog__eyebrow">{eyebrow}</p> : null}
        <h2 className="hrl-detail__title" ref={headingRef} tabIndex={-1}>
          {title}
        </h2>
        {tags ? <div className="hrl-detail__tags">{tags}</div> : null}
      </div>
      {actions ? <div className="mhr-detail-actions">{actions}</div> : null}
    </div>
  );
}

/** A label and its value, in a `.tc-facts` list. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}
