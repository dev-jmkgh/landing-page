'use client';

import Link from 'next/link';
import { useCallback, useId, useState } from 'react';
import { CellStack, DataTable, type Column } from '@/components/admin/DataTable';
import { LoaderBlock, LoadingOverlay } from '@/components/admin/Loader';
import { HR_APPROVALS_PATH, hasHrOffice, isApprover, useAdminAccess } from '@/components/admin/useAdminSession';
import { BASE_PATH } from '@/lib/paths';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { ATTENDANCE_STATUS_LABELS, DAY_STATUS_LABELS, DAY_STATUS_TONE, WORK_MODE_LABELS, minutesAsHours } from '@/lib/hr';
import { formatCalendarDay, formatLeaveRange, HALF_DAY_LABELS, LEAVE_KIND_LABELS } from '@/lib/hrLeave';
import { formatInr, monthLabel } from '@/lib/hrPayroll';
import { formatDateTime, formatTime } from '@/lib/telecalling';
import { pagesIn, selfServiceApi, type Dashboard, type TeamMember } from '@/lib/selfService';
import { Pager, StatCard, StatGrid, StatGridSkeleton, Tag } from '../telecalling/shared';
import { LoadError, clockText, useLoad, useSectionLink } from './shared';

/**
 * My HR's home: today at a glance, what is waiting, the latest notices — and, for a
 * manager, the team's day and the approvals waiting for them.
 *
 * One request for the employee's part (`/hr/dashboard`), so every figure on it is the
 * same moment. Each figure links to the page that lists what it counts. Nothing here acts
 * on its own; and checking in and out stays on the phone.
 */

const TEAM_PAGE_SIZE = 10;

type TodaySummary = { value: string; hint?: string; tone: 'default' | 'good' | 'warn' | 'bad' };

function todaySummary(today: Dashboard['today']): TodaySummary {
  const { day, assignment } = today;
  const override =
    assignment.dayOverride === 'wfh' ? 'Working from home today' : assignment.dayOverride === 'field' ? 'Field work today' : undefined;

  if (!day) return { value: 'Not checked in', hint: override ?? 'Check in on the JMK HR app', tone: 'default' };
  if (day.liveStatus === 'checked_in') {
    return { value: 'Checked in', hint: `Since ${formatTime(day.openSessionStartedAt ?? day.checkedInAt)}`, tone: 'good' };
  }
  if (day.liveStatus === 'checked_out') {
    return {
      value: 'Checked out',
      hint: day.workedMinutes !== null ? `${minutesAsHours(day.workedMinutes)} so far` : undefined,
      tone: 'default',
    };
  }
  return {
    value: ATTENDANCE_STATUS_LABELS[day.status],
    hint: day.workedMinutes !== null ? `${minutesAsHours(day.workedMinutes)} worked` : undefined,
    tone: day.status === 'present' ? 'good' : day.status === 'absent' ? 'bad' : 'warn',
  };
}

function firstName(name: string | undefined): string {
  return name?.trim().split(/\s+/)[0] ?? 'there';
}

export function HomePanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const access = useAdminAccess();
  const me = access?.selfService.hr ?? null;
  const link = useSectionLink();

  const loader = useCallback((signal: AbortSignal) => selfServiceApi.dashboard(signal), []);
  const { data, loading, error, reload } = useLoad(loader, onUnauthorized, 'Could not load your day.');

  const approver = access ? isApprover(access) : false;
  const pendingApprovals = access?.approvalsPending ?? null;
  const hrOffice = access ? hasHrOffice(access) : false;

  if (!data) {
    if (error) return <LoadError message={error} onRetry={reload} />;
    return (
      <div className="mhr">
        <StatGridSkeleton count={4} />
        <LoaderBlock label="Loading your day…" />
      </div>
    );
  }

  const today = todaySummary(data.today);
  const { day, assignment } = data.today;
  const next = data.leave.nextApproved;

  return (
    <div className="mhr">
      {error ? <LoadError message={error} onRetry={reload} /> : null}

      <header className="mhr-hello">
        <div>
          <p className="mhr-hello__date">{formatCalendarDay(data.today.date)}</p>
          <h2 className="mhr-hello__title">Hello, {firstName(me?.name)}</h2>
          {me ? <p className="tc-muted">{me.employeeCode}</p> : null}
        </div>
        <div className="mhr-hello__actions">
          <a className="btn btn--primary btn--sm" {...link('leave', { apply: '1' })}>
            <Icon name="add" size={15} />
            Apply for leave
          </a>
          <a className="btn btn--outline btn--sm" {...link('requests', { new: '1' })}>
            New HR request
          </a>
        </div>
      </header>

      {data.today.missingPunch ? (
        <FormAlert variant="info">
          Your check-out is missing on {formatCalendarDay(data.today.missingPunch.workDate)}, so that day&apos;s hours
          count as zero until it is corrected.{' '}
          <a className="tc-alert-link" {...link('attendance', { correct: data.today.missingPunch.workDate })}>
            Ask for a correction
          </a>
        </FormAlert>
      ) : null}

      <LoadingOverlay busy={loading}>
        <StatGrid>
          <StatCard icon="clock" value={today.value} label="Today" hint={today.hint} tone={today.tone} {...link('attendance')} />
          <StatCard
            icon="calendar"
            value={data.leave.pendingRequests}
            label="Waiting for a decision"
            hint="Your leave, work from home and field work"
            tone={data.leave.pendingRequests > 0 ? 'warn' : 'default'}
            {...link('leave', { status: 'pending' })}
          />
          <StatCard icon="inbox" value={data.requests.open} label="Open HR requests" {...link('requests')} />
          <StatCard
            icon="megaphone"
            value={data.notifications.unread}
            label="Unread notifications"
            {...link('notifications', { unread: '1' })}
          />
          {approver ? (
            <StatCard
              icon="check"
              value={pendingApprovals ?? '—'}
              label="Approvals waiting for you"
              tone={(pendingApprovals ?? 0) > 0 ? 'warn' : 'default'}
              // The HR office decides under HR management; a team manager here in My HR.
              {...(hrOffice ? { href: `${BASE_PATH}${HR_APPROVALS_PATH}` } : link('approvals'))}
            />
          ) : null}
        </StatGrid>

        <div className="mhr-cards">
          <section className="tc-card hrl-card" aria-labelledby="mhr-today">
            <div className="hrl-card__head">
              <h3 className="hrl-card__title" id="mhr-today">
                Today
              </h3>
            </div>
            <dl className="tc-facts">
              <dt>First in</dt>
              <dd>{day?.checkedInAt ? formatTime(day.checkedInAt) : 'Not yet'}</dd>
              <dt>Last out</dt>
              <dd>
                {day?.checkedOutAt ? formatTime(day.checkedOutAt) : day?.liveStatus === 'checked_in' ? 'Still in' : '—'}
              </dd>
              {day && day.workedMinutes !== null ? (
                <>
                  <dt>Worked</dt>
                  <dd>{minutesAsHours(day.workedMinutes)}</dd>
                </>
              ) : null}
              <dt>Shift</dt>
              <dd>
                {assignment.shift
                  ? `${assignment.shift.name}, ${clockText(assignment.shift.startsAt)} – ${clockText(assignment.shift.endsAt)}`
                  : 'None set'}
              </dd>
              <dt>Works</dt>
              <dd>
                {assignment.dayOverride === 'wfh'
                  ? 'From home today'
                  : assignment.dayOverride === 'field'
                    ? 'In the field today'
                    : WORK_MODE_LABELS[assignment.workMode]}
                {assignment.location && !assignment.dayOverride ? ` · ${assignment.location.name}` : ''}
              </dd>
            </dl>
            <p className="mhr-phone-note">
              <Icon name="phone" size={15} />
              Check in and out on the JMK HR app on your phone.
            </p>
          </section>

          <section className="tc-card hrl-card" aria-labelledby="mhr-leave">
            <div className="hrl-card__head">
              <h3 className="hrl-card__title" id="mhr-leave">
                Leave
              </h3>
            </div>
            {next ? (
              <p className="mhr-line">
                <strong>{next.startDate <= data.today.date ? 'Now' : 'Next'}:</strong> {next.typeName},{' '}
                {formatLeaveRange(next.startDate, next.endDate)}
                {next.kind !== 'leave' ? ` (${LEAVE_KIND_LABELS[next.kind]})` : ''}
              </p>
            ) : (
              <p className="tc-muted">No approved leave coming up.</p>
            )}
            <p className="mhr-line">
              {data.leave.pendingRequests === 0
                ? 'Nothing waiting for a decision.'
                : `${data.leave.pendingRequests} ${data.leave.pendingRequests === 1 ? 'request' : 'requests'} waiting for a decision.`}
            </p>
            <div className="mhr-card-links">
              <a className="tc-link-button" {...link('leave')}>
                See my leave
              </a>
            </div>
          </section>

          <section className="tc-card hrl-card" aria-labelledby="mhr-notices">
            <div className="hrl-card__head">
              <h3 className="hrl-card__title" id="mhr-notices">
                Notices
              </h3>
              {data.notifications.unread > 0 ? <Tag tone="progress">{data.notifications.unread} unread</Tag> : null}
            </div>
            {data.notifications.latest.length === 0 ? (
              <p className="tc-muted">Nothing new.</p>
            ) : (
              <ul className="mhr-list">
                {data.notifications.latest.map((notice) => (
                  <li key={notice.id} className="mhr-list__item" data-unread={notice.readAt ? undefined : 'true'}>
                    <span className="mhr-list__title">{notice.title}</span>
                    {notice.body ? <span className="mhr-list__body">{notice.body}</span> : null}
                    <span className="mhr-list__meta">{formatDateTime(notice.createdAt)}</span>
                  </li>
                ))}
              </ul>
            )}
            <div className="mhr-card-links">
              <a className="tc-link-button" {...link('notifications')}>
                All notifications
              </a>
            </div>
          </section>

          <section className="tc-card hrl-card" aria-labelledby="mhr-holidays">
            <div className="hrl-card__head">
              <h3 className="hrl-card__title" id="mhr-holidays">
                Coming up
              </h3>
            </div>
            {data.holidays.upcoming.length === 0 ? (
              <p className="tc-muted">No holidays in the next year.</p>
            ) : (
              <ul className="mhr-list">
                {data.holidays.upcoming.map((holiday) => (
                  <li key={holiday.id} className="mhr-list__item">
                    <span className="mhr-list__title">{holiday.name}</span>
                    <span className="mhr-list__meta">
                      {formatCalendarDay(holiday.date)}
                      {holiday.isOptional ? ' · optional' : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {data.payslip.latest ? (
              <div className="hrl-card__section">
                <p className="mhr-line">
                  Latest payslip: <strong>{monthLabel(data.payslip.latest.period)}</strong>, net{' '}
                  {formatInr(data.payslip.latest.netPay)}
                </p>
                <div className="mhr-card-links">
                  <a className="tc-link-button" {...link('payslips')}>
                    My payslips
                  </a>
                </div>
              </div>
            ) : null}
          </section>
        </div>
      </LoadingOverlay>

      {me?.isManager ? <TeamToday onUnauthorized={onUnauthorized} /> : null}

      {hrOffice ? (
        <section className="tc-card mhr-office">
          <div>
            <h3 className="hrl-card__title">HR office</h3>
            <p className="tc-muted">The HR pages for everyone you look after: people, attendance, leave and payroll.</p>
          </div>
          <Link className="btn btn--outline btn--sm" href="/admin/hr/">
            Open HR
            <Icon name="arrowRight" size={15} />
          </Link>
        </section>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* A manager's team                                                            */
/* -------------------------------------------------------------------------- */

function TeamToday({ onUnauthorized }: { onUnauthorized: () => void }) {
  const uid = useId();
  const [page, setPage] = useState(1);
  const loader = useCallback(
    (signal: AbortSignal) => selfServiceApi.team.members({ page, pageSize: TEAM_PAGE_SIZE }, signal),
    [page],
  );
  const { data, loading, error, reload } = useLoad(loader, onUnauthorized, 'Could not load your team.');

  const columns: Column<TeamMember>[] = [
    {
      key: 'person',
      header: 'Person',
      render: (member) => (
        <CellStack
          primary={member.name}
          secondary={[member.employeeCode, member.designationName].filter(Boolean).join(' · ')}
        />
      ),
    },
    {
      key: 'today',
      header: 'Today',
      width: '10rem',
      render: (member) => (
        <Tag tone={DAY_STATUS_TONE[member.today.status]}>{DAY_STATUS_LABELS[member.today.status]}</Tag>
      ),
    },
    {
      key: 'times',
      header: 'In – out',
      width: '11rem',
      nowrap: true,
      render: (member) =>
        member.today.checkedInAt ? (
          <span>
            {formatTime(member.today.checkedInAt)} –{' '}
            {member.today.currentlyIn ? 'now' : member.today.checkedOutAt ? formatTime(member.today.checkedOutAt) : '—'}
          </span>
        ) : (
          <span className="tc-muted">—</span>
        ),
    },
    {
      key: 'leave',
      header: 'Away',
      width: '13rem',
      render: (member) =>
        member.today.leave ? (
          <CellStack
            primary={member.today.leave.typeName}
            secondary={member.today.leave.halfDay !== 'none' ? HALF_DAY_LABELS[member.today.leave.halfDay] : undefined}
          />
        ) : (
          <span className="tc-muted">—</span>
        ),
    },
  ];

  return (
    <section className="mhr-section" aria-labelledby={`${uid}-title`}>
      <div className="tc-panel-head">
        <h3 className="tc-section-title" id={`${uid}-title`} style={{ margin: 0 }}>
          Your team today
        </h3>
      </div>

      {error ? <LoadError message={error} onRetry={reload} /> : null}

      {data === null ? (
        loading ? <LoaderBlock label="Loading your team…" minHeight="8rem" /> : null
      ) : data.total === 0 ? (
        <p className="tc-muted">Nobody reports to you yet.</p>
      ) : (
        <LoadingOverlay busy={loading}>
          <DataTable columns={columns} rows={data.items} rowKey={(member) => member.id} minWidth="44rem" caption="Your team today" />
          {data.total > data.pageSize ? (
            <Pager
              page={data.page}
              totalPages={pagesIn(data)}
              total={data.total}
              noun="person"
              nounPlural="people"
              busy={loading}
              onChange={setPage}
            />
          ) : null}
        </LoadingOverlay>
      )}
    </section>
  );
}
