import type { Metadata } from 'next';
import Link from 'next/link';

/**
 * The HR knowledge base: how the HR app and the HR admin screens are used, and by whom.
 *
 * A plain reading page at `/knowledge-base/`, deliberately not a section of the admin
 * application: there is nothing to load and nothing to sign in for, so it opens instantly
 * and can be linked from anywhere. It sits in the `(admin)` route group for that group's
 * layout — no marketing header or enquiry widget — and its `noindex`, and `robots.ts`
 * keeps crawlers away as well. It contains no data, only how things work.
 *
 * Keep it in step with the product. When a screen or a rule changes, change it here.
 */

export const metadata: Metadata = {
  // The root layout's template appends the company name.
  title: 'HR knowledge base',
  description: 'How employees, managers and administrators use the JMK HR app and admin portal.',
  robots: { index: false, follow: false, nocache: true },
};

const SECTIONS = [
  { id: 'roles', title: 'Who uses what' },
  { id: 'signup', title: 'Joining: sign-up and approval' },
  { id: 'employee', title: 'Employees: using the HR app' },
  { id: 'manager', title: 'Team managers and HR admins in the app' },
  { id: 'earned-leave', title: 'Earned Leave: credit and approval' },
  { id: 'permission', title: 'Permission: a few hours off' },
  { id: 'on-behalf', title: 'HR raising requests for an employee' },
  { id: 'website', title: 'The website for everyone: My HR and approvals' },
  { id: 'workflows', title: 'Who approves: workflows, stand-ins and reporting lines' },
  { id: 'request-types', title: 'Request types: HR’s own kinds of request' },
  { id: 'portal', title: 'The admin portal (HR)' },
  { id: 'access', title: 'Admin portal access, and which apps people can open' },
  { id: 'setup', title: 'First-time setup' },
  { id: 'monthly', title: 'Payroll: how a pay period works' },
  { id: 'automatic', title: 'What happens automatically' },
  { id: 'faq', title: 'Common questions' },
] as const;

export default function KnowledgeBasePage() {
  return (
    <main className="kb">
      <header className="kb__header">
        <p className="kb__eyebrow">JMK Global Holdings · HR</p>
        <h1>HR knowledge base</h1>
        <p className="kb__lead">
          How employees, team managers and administrators use the JMK HR app and the HR
          section of the admin portal.
        </p>
        <p className="kb__links">
          <Link href="/admin/hr/">Open the HR admin portal</Link>
        </p>
      </header>

      <nav className="kb__toc" aria-label="On this page">
        <p className="kb__toc-title">On this page</p>
        <ol>
          {SECTIONS.map((section) => (
            <li key={section.id}>
              <a href={`#${section.id}`}>{section.title}</a>
            </li>
          ))}
        </ol>
      </nav>

      <article className="kb__body">
        {/* ------------------------------------------------------------ roles */}
        <section id="roles">
          <h2>Who uses what</h2>
          <div className="kb__table-wrap">
            <table className="kb__table">
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  <th scope="col">Where they work</th>
                  <th scope="col">What they can do</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><strong>Employee</strong></td>
                  <td>HR mobile app, or the website (My HR)</td>
                  <td>Their own attendance, leave, payslips, HR requests, documents and profile.</td>
                </tr>
                <tr>
                  <td><strong>Team manager</strong> (app role “HR manager”)</td>
                  <td>HR mobile app, or the website (My HR, Approvals)</td>
                  <td>
                    Everything an employee can, plus approve their <em>direct reports’</em> work
                    from home, field work and attendance corrections, see their leave requests,
                    and see who in the team is in today.
                  </td>
                </tr>
                <tr>
                  <td><strong>HR admin</strong> (app role “HR admin”)</td>
                  <td>HR mobile app</td>
                  <td>The same as a team manager, but for every employee.</td>
                </tr>
                <tr>
                  <td><strong>Administrator</strong> (portal role admin)</td>
                  <td>Admin portal → HR</td>
                  <td>
                    Everything: set-up, approvals, corrections, payroll, reports and the audit
                    log.
                  </td>
                </tr>
                <tr>
                  <td><strong>Manager / supervisor</strong> (portal role)</td>
                  <td>Admin portal → HR</td>
                  <td>View only. No changes, and no payroll or audit log.</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="kb__note">
            Every employee can sign in on the website for My HR. The HR pages of the portal need an
            HR office role. Giving someone the “HR admin” role in the app lets them approve; it does
            not open the HR pages. See <a href="#website">The website for everyone</a> and{' '}
            <a href="#access">Admin portal access</a>.
          </p>
          <p className="kb__note">
            Each person has one JMK account: one email and one password for every JMK app they
            use. A telecaller who also needs the HR app signs up in it with the same email and
            the password they already use, or HR adds them. They appear under HR → Employees
            once they have been added to HR, and each app still approves, switches off or
            deletes them on its own.
          </p>
        </section>

        {/* ----------------------------------------------------------- signup */}
        <section id="signup">
          <h2>Joining: sign-up and approval</h2>
          <ol>
            <li>
              <strong>Create an account</strong> in the HR app: full name, work email, mobile
              number (a 10-digit Indian mobile, one account per number), and a password of at
              least 12 characters, typed twice.
            </li>
            <li>
              <strong>Confirm the email address</strong> with the six-digit code that is emailed.
              The code lasts 10 minutes; a new one can be requested after a minute.
            </li>
            <li>
              <strong>Wait for approval.</strong> An administrator approves the account in the
              portal (HR → Employees → Pending approval). An account cannot be approved until
              its email is confirmed.
            </li>
            <li>
              <strong>Sign in.</strong> Someone who confirmed nothing yet is taken back to the
              code screen when they try.
            </li>
          </ol>
          <p>
            Alternatively an administrator adds the employee directly (HR → Employees → Add
            employee) with a starting password; that account is approved and active at once.
          </p>
          <p>
            Either way, an administrator then sets the employee’s <strong>attendance rule</strong>{' '}
            (workplace, shift, office / remote / field). An office worker without a workplace
            cannot check in.
          </p>
        </section>

        {/* --------------------------------------------------------- employee */}
        <section id="employee">
          <h2>Employees: using the HR app</h2>

          <h3>Home</h3>
          <p>
            Today’s check-in and hours worked, a prompt if a check-out was missed, pending
            requests, notifications, the latest payslip, upcoming holidays and quick links.
          </p>

          <h3>Attendance</h3>
          <ul>
            <li>
              <strong>Check in and out</strong> as often as needed in a day — out for lunch and
              back in counts as two sessions of one day.
            </li>
            <li>
              <strong>Location:</strong> office workers must be inside their workplace’s radius.
              Remote and field workers are not location-checked, and nor is anyone on an approved
              work-from-home or field-work day. Location is read only at the moment of a punch.
            </li>
            <li>
              <strong>History and month calendar:</strong> every day shown as present, late, half
              day, absent, on leave, holiday or weekly off.
            </li>
            <li>
              <strong>Corrections:</strong> a forgotten punch is corrected with a request, up to
              30 days back. A missed check-out is closed automatically at zero hours and the app
              asks for a correction.
            </li>
            <li>
              <strong>Reminders</strong> (optional, on the Attendance screen): a reminder to
              check in after the shift starts, and to check out after it ends.
            </li>
          </ul>

          <h3>Leave</h3>
          <ul>
            <li>
              <strong>Earned Leave</strong> is the one leave with a balance. The app does not
              show the balance — HR sees it in the portal (see{' '}
              <a href="#earned-leave">Earned Leave</a>).
            </li>
            <li>
              Apply for leave, work from home or field work, for a range of dates. Before
              sending, the app shows how many working days it costs (weekly offs and holidays are
              free).
            </li>
            <li>Track requests, cancel pending ones (or approved ones not yet started), and see the holiday calendar.</li>
            <li>
              <strong>Permission:</strong> a few hours off within a working day — a bank visit, a
              school meeting — with a from and to time and a reason. HR decides it (see{' '}
              <a href="#permission">Permission</a>).
            </li>
            <li>
              <strong>Compensatory leave:</strong> working a full day on a weekly off or a holiday
              (at least the shift’s full-day hours) earns one day off. The employee picks the day
              they worked and the day they want off, in one request; it must be taken within 30
              days of the day worked (HR can change this). The app lists only the days that
              qualify, and HR approves it in the portal.
            </li>
          </ul>

          <h3>Payslips</h3>
          <p>
            Each month’s payslip appears once payroll is approved: earnings, deductions, loss of
            pay days and net pay, with a <strong>Download PDF</strong> button.
          </p>

          <h3>HR requests, documents, notifications</h3>
          <ul>
            <li>
              Raise a request: <em>Update my details</em> (phone, address, emergency contact,
              date of birth — HR applies it), a letter, a pay question, an attendance, leave or IT
              issue, one of the kinds HR has added (see{' '}
              <a href="#request-types">Request types</a>), or anything else. Each request is a
              conversation with HR.
            </li>
            <li>Documents HR has shared — with everyone (a policy) or personally (an offer letter).</li>
            <li>
              Notifications for decisions, payslips, HR replies, announcements and missed
              check-outs.
            </li>
          </ul>

          <h3>Profile</h3>
          <p>
            The employment record (department, designation, manager, joining date, status) and
            personal details, with “Request a change” for anything that is wrong.
          </p>
        </section>

        {/* ---------------------------------------------------------- manager */}
        <section id="manager">
          <h2>Team managers and HR admins in the app</h2>
          <p>
            Team managers and HR admins get a <strong>My team</strong> area, reached from Home and
            from the Leave tab:
          </p>
          <ul>
            <li>
              <strong>Approvals</strong> — the team’s pending work-from-home, field-work and
              attendance correction requests, with Approve or Decline (declining asks for a
              reason). The employee is notified and the decision is recorded in the audit log.
            </li>
            <li>
              <strong>Leave</strong> — the team’s leave requests are listed so the manager can
              plan around them, but only HR decides leave, in the portal. The manager is notified
              when someone in the team applies.
            </li>
            <li>
              <strong>Today</strong> — who in the team is in, on leave, working from home, on
              field work, or not in yet.
            </li>
          </ul>
          <p>
            A team manager’s team is the employees whose manager is set to them (HR → Employees
            → Edit record → Manager). An HR admin’s team is everyone. Nobody can approve their
            own request. A role change takes effect the next time the person’s app refreshes its
            sign-in (within a few minutes, or on next sign-in).
          </p>
          <p>
            <strong>Approvals</strong> lists everything waiting for the person, whatever the request
            and whoever it belongs to. It follows the approval workflows (see{' '}
            <a href="#workflows">Who approves</a>). With the workflows as they come, that is the
            team&apos;s requests above. If HR changes a workflow, it can also include requests at a
            later stage, from a department they head, or as someone&apos;s stand-in.
          </p>
        </section>

        {/* ----------------------------------------------------- earned leave */}
        <section id="earned-leave">
          <h2>Earned Leave: credit and approval</h2>
          <p>
            Earned Leave is the only leave with a balance. Casual, sick and unpaid leave are
            switched off; work from home, field work and compensatory leave carry on as before.
          </p>
          <h3>How it is credited</h3>
          <ul>
            <li>
              On the 1st of each month, 1 day is credited for the month just ended — to each
              employee who worked that whole month with <strong>no loss of pay</strong>: no
              absence, no half day short, and no unpaid leave.
            </li>
            <li>
              Nothing during <strong>probation</strong>. Credit starts with the first full month
              after the confirmation date (HR → Employees → Edit record → Confirmed on; setting the
              status from Probation to Active records today if no date is given).
            </li>
            <li>
              Nothing from the month the <strong>notice period</strong> starts in (Notice period
              from; recorded as today when the status is set to Notice period).
            </li>
            <li>
              Nothing for a month joined or left part-way. The balance carries forward from year
              to year.
            </li>
          </ul>
          <h3>Who sees it</h3>
          <p>
            Only HR. Employees see no balance in the app. In the portal, Leave → Balances and each
            employee’s Leave tab show the balance and its <strong>ledger</strong> — every
            monthly credit, leave taken, leave cancelled and adjustment, with the balance after
            each. <strong>Adjust balance</strong> adds or takes off days with a reason, e.g. an
            opening balance carried over from before; it is recorded in the audit log.
          </p>
          <h3>Approving</h3>
          <ul>
            <li>
              Only HR decides leave, in the portal (Leave → Requests). An application is never
              refused for want of balance.
            </li>
            <li>
              On approval HR can <strong>change the dates</strong> (approve fewer days, or other
              days) and choose <strong>how many days are paid</strong>. By default as many days as
              the balance covers are paid; the rest are <strong>loss of pay</strong>. The paid
              days are the first ones, and the dialog shows the split before approving.
            </li>
            <li>
              The employee is told the dates approved and how many days are unpaid. Payroll counts
              the unpaid days as loss of pay, and they cost that month’s Earned Leave credit.
            </li>
            <li>
              Cancelling approved Earned Leave before it starts gives the paid days back to the
              balance.
            </li>
          </ul>
        </section>

        {/* ------------------------------------------------------- permission */}
        <section id="permission">
          <h2>Permission: a few hours off</h2>
          <p>
            Permission is time off <strong>within a working day</strong> — say 10:00 to 12:00 — not
            leave. The employee works the rest of the day.
          </p>
          <ul>
            <li>
              <strong>Asking:</strong> in the HR app, with the day, a from and to time (at least 15
              minutes) and a reason; up to 30 days back or 90 days ahead. Weekly offs, holidays and
              days already on leave need no permission and are refused.
            </li>
            <li>
              <strong>The monthly hours:</strong> HR sets how many hours each employee may take in a
              calendar month (Organisation → HR settings, e.g. 4h). Approved and waiting requests count
              together. 0h switches Permission off. Employees see the policy, not what is left of it.
            </li>
            <li>
              <strong>Deciding:</strong> HR approves or rejects in the portal (Permission). The
              dialog shows the employee&apos;s month — the allowance, what is approved, what is waiting
              and what is left. An approval that would take them past the allowance is refused.
            </li>
            <li>
              <strong>How it counts:</strong> approved hours count as worked when the day is judged,
              so the day is not marked as a half day or absent because of them. A permission that
              starts at the beginning of the shift also excuses arriving late until it ends.
            </li>
            <li>
              The employee can cancel a pending request, or an approved one for a later day.
            </li>
          </ul>
        </section>

        {/* -------------------------------------------------------- on behalf */}
        <section id="on-behalf">
          <h2>HR raising requests for an employee</h2>
          <p>
            When somebody rings in sick, forgets a punch or asks for a letter at the desk, HR can
            raise it for them in the portal: <strong>Apply for an employee</strong> under Leave and
            Permission, <strong>Raise for an employee</strong> under Corrections and Requests. Choose
            the employee first, then fill in the form. For leave and permission the portal checks the
            request as you type — the working days, the monthly hours, and anything that would stop it.
          </p>
          <ul>
            <li>
              The request is the <strong>employee&apos;s</strong>: it shows in their HR app, counts
              against their balance or allowance, and they are told about it.
            </li>
            <li>
              It waits for a decision like any other request. Someone who may also approve can tick{' '}
              <strong>Approve now</strong> (with an optional note); if the approval cannot go through,
              the request is still added and waits, and the portal says why.
            </li>
            <li>
              <strong>“Added by …”</strong> on the request, in the portal lists and details, shows who
              raised it. The audit log records it too.
            </li>
            <li>
              Profile changes are not raised as requests: edit the employee&apos;s record instead.
            </li>
          </ul>
        </section>

        {/* ---------------------------------------------------------- website */}
        <section id="website">
          <h2>The website for everyone: My HR and approvals</h2>
          <p>
            Everyone with a JMK account signs in on the website with the same email and password they
            use in the apps. What they see depends on what their account can open.
          </p>
          <ul>
            <li>
              <strong>My HR</strong> — for every employee. It covers their day, attendance, leave,
              Permission, attendance corrections, HR requests, payslips and notifications, as in the
              HR app. Checking in and out stays in the app on the phone, because it uses the
              phone&apos;s location.
            </li>
            <li>
              <strong>Home</strong> adapts to the person. A team manager also sees their team&apos;s
              day and what is waiting for their approval. HR staff get a link to the HR pages.
            </li>
            <li>
              <strong>Approvals</strong> — for anyone who approves. It shows the same list as in the
              app, with approve or reject and the request&apos;s progress. HR office staff find it
              under <strong>HR management → Approvals</strong>; a team manager finds it under My HR.
            </li>
            <li>
              <strong>The HR pages</strong> of the portal (HR management) open for whoever holds an
              HR office role, whether or not they also work in Telecalling. Someone in the HR office
              who only approves and manages, with no HR profile of their own, sees no My HR.
            </li>
            <li>
              Someone with nothing on the website, such as a telecaller, is told to use the app on
              their phone.
            </li>
          </ul>
        </section>

        {/* -------------------------------------------------------- workflows */}
        <section id="workflows">
          <h2>Who approves: workflows, stand-ins and reporting lines</h2>
          <p>
            Each kind of request has an <strong>approval workflow</strong> (HR → Workflows). Out of
            the box they work exactly as before:
          </p>
          <ul>
            <li>Leave and Permission go to HR.</li>
            <li>
              Work from home, field work and attendance corrections go to the reporting manager, or
              to an HR admin in the app. When there is no manager, they go to HR.
            </li>
          </ul>
          <p>HR can change who approves:</p>
          <ul>
            <li>
              <strong>Stages</strong>: up to six, in order — for example the manager, then HR. A
              stage can need one approver, or everyone in it.
            </li>
            <li>
              <strong>Approvers</strong>: the reporting manager, a manager further up, the head of
              the employee&apos;s department, named people, an approval group, or everyone who holds a
              given permission.
            </li>
            <li>
              <strong>Which workflow applies</strong>: a workflow can apply only when its conditions
              hold, such as more than 3 days, a department, or raised by HR. The highest priority
              wins; otherwise the default applies.
            </li>
            <li>
              <strong>When nobody can take a stage</strong> (no manager, no department head), the
              fallback you choose takes it, and otherwise HR does. A request is never left with no
              one.
            </li>
            <li>
              <strong>Escalation</strong>: a request left waiting longer than the hours you set is
              also sent to someone else. The first approver can still act on it.
            </li>
            <li>
              A change to a workflow applies to new requests. Requests already waiting keep the
              workflow they started with.
            </li>
          </ul>
          <p>
            Each request shows its <strong>approval progress</strong>: the stages, who it is waiting
            for, and who did what. The employee sees it on their request. Nobody can approve their
            own request. HR office admins can still decide any request at any stage; that is the
            “Decide any request at any stage” permission, and it is recorded as such.
          </p>
          <p>
            <strong>Stand-ins</strong>: an approver who will be away can name someone to act on
            their approvals for a stretch of days (Approvals → My stand-in, in the app or on the
            website). HR can also name one under HR → Reporting lines. The stand-in sees those
            requests marked as standing in, and the history says so.
          </p>
          <p>
            <strong>Reporting lines</strong> (HR → Reporting lines) shows who reports to whom, a
            level at a time. Department heads are set under HR → Organisation. The manager itself
            is still set on the employee&apos;s record.
          </p>
        </section>

        {/* ---------------------------------------------------- request types */}
        <section id="request-types">
          <h2>Request types: HR&apos;s own kinds of request</h2>
          <p>
            Besides the kinds every company starts with (a letter, pay, attendance, leave, IT, something
            else), HR can add its own — a salary advance, a laptop, travel — under{' '}
            <strong>HR → Workflows → Request types</strong>. Each one has:
          </p>
          <ul>
            <li>
              <strong>A name and a description</strong>, which employees see when they choose what to ask for.
            </li>
            <li>
              <strong>A short form</strong> of up to 15 questions: short or long text, a number, a date, yes or no,
              or a choice from a list. A question can be required. With no questions, the employee writes a
              subject and the details.
            </li>
            <li>
              <strong>Approval</strong>: it goes straight to HR, or it needs approval first. A new type that needs
              approval goes to the employee&apos;s reporting manager first (HR when there is none). Use{' '}
              <strong>Edit approval steps</strong> to change who approves and add more steps, as for leave. The
              steps can depend on the answers, for example an amount of more than 50,000 also going to a
              department head.
            </li>
            <li>
              <strong>After approval</strong>: HR then handles it in Requests, or approval completes it.
            </li>
            <li>
              <strong>On or off</strong>: a type that is switched off is no longer offered. A type HR added can be
              deleted until a request has been raised with it; after that, switch it off instead. The built-in
              kinds can be renamed or switched off but not deleted, and Profile update stays as it is.
            </li>
          </ul>
          <p>
            Employees raise these in the HR app or under My HR → Requests. While a request waits for approval
            it shows <em>Waiting for approval</em>, and its progress is on the request. Approvers decide it in{' '}
            <strong>Approvals</strong> (filter <em>Other requests</em>), like leave; HR cannot move it in
            Requests until it is approved. If it is declined, the employee is told with the approver&apos;s note.
          </p>
        </section>

        {/* ----------------------------------------------------------- portal */}
        <section id="portal">
          <h2>The admin portal (HR)</h2>
          <div className="kb__table-wrap">
            <table className="kb__table">
              <thead>
                <tr>
                  <th scope="col">Section</th>
                  <th scope="col">What it is for</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><strong>Dashboard</strong></td>
                  <td>
                    Today at a glance — present, late, on leave, not yet in — what needs a
                    decision, a 14-day trend, headcount by department, and the last payroll
                    (administrators only).
                  </td>
                </tr>
                <tr>
                  <td><strong>Employees</strong></td>
                  <td>
                    Approve or reject sign-ups; add employees; edit records (department,
                    designation, manager, joining date, access role, employment status,
                    confirmation and notice dates); set the
                    attendance rule; switch accounts off; set a new password for someone who
                    forgot theirs; delete an employee. Each record has attendance, calendar and
                    leave-balance tabs.
                  </td>
                </tr>
                <tr>
                  <td><strong>Attendance</strong></td>
                  <td>
                    The daily register with filters; <em>Correct day</em> (requires a reason,
                    audited); <em>Exceptions</em> — punches flagged for a mock location, a wrong
                    phone clock or poor GPS, and missed check-outs, to review.
                  </td>
                </tr>
                <tr>
                  <td><strong>Corrections</strong></td>
                  <td>
                    Approve or reject employees’ attendance correction requests, or raise one for an
                    employee.
                  </td>
                </tr>
                <tr>
                  <td><strong>Leave</strong></td>
                  <td>
                    Approve leave — as asked, for other dates, or with fewer days paid — or reject
                    it; apply for leave for an employee; each employee’s Earned Leave balance and
                    ledger, with adjustments; leave types; holidays.
                  </td>
                </tr>
                <tr>
                  <td><strong>Permission</strong></td>
                  <td>
                    Approve or reject requests for a few hours off within a working day, with the
                    employee’s hours for that month in view; apply for one for an employee.
                  </td>
                </tr>
                <tr>
                  <td><strong>Requests</strong></td>
                  <td>
                    Reply to HR requests and move them through in progress, resolved or rejected;
                    raise one for an employee; filter by request type. Resolving a profile update
                    applies the change to the employee’s record. A request waiting for approval is
                    decided under Approvals first.
                  </td>
                </tr>
                <tr>
                  <td><strong>Documents</strong></td>
                  <td>
                    Share PDFs or images with everyone or with one employee; send announcements to
                    everyone or to a department.
                  </td>
                </tr>
                <tr>
                  <td><strong>Payroll</strong> (administrators only)</td>
                  <td>
                    Salary structures per employee; pay periods — open one, calculate payslips
                    at any time to see the figures so far, approve after it ends to publish
                    them; the pay cycle (e.g. 26th to 25th); CSV export and payslip PDFs.
                  </td>
                </tr>
                <tr>
                  <td><strong>Reports</strong></td>
                  <td>
                    Attendance summary, daily attendance, leave, employee list and payroll
                    (administrators only), each with a CSV download.
                  </td>
                </tr>
                <tr>
                  <td><strong>Workplaces</strong></td>
                  <td>
                    Sites with a map point and an allowed radius; shifts with times, a grace
                    period and weekly off days.
                  </td>
                </tr>
                <tr>
                  <td><strong>Organisation</strong></td>
                  <td>
                    Departments and designations; HR settings — the date attendance tracking
                    starts, the default weekly off, how many days compensatory leave can be used
                    within, and how many hours of permission each employee may take a month.
                  </td>
                </tr>
                <tr>
                  <td><strong>Audit log</strong> (administrators only)</td>
                  <td>Who changed or approved what, and when.</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        {/* ----------------------------------------------------------- access */}
        <section id="access">
          <h2>Admin portal access, and which apps people can open</h2>
          <p>
            A portal login is created by a developer on the server, from the backend folder.
            The first command creates the login and asks for a password; the second gives it a
            role:
          </p>
          <pre className="kb__code">
            <code>
              npm run admin:password -- officer@jmkglobalholdings.com --create{'\n'}
              npm run admin:link -- officer@jmkglobalholdings.com --name &quot;Officer Name&quot; --role admin
            </code>
          </pre>
          <p>
            Use <code>--role supervisor</code> for view-only access. The same login also opens
            the telecalling admin screens, because the portal has one administrator identity for
            both.
          </p>
          <p>
            Anyone with a JMK account can also sign in with their own email and password. They see
            only what their roles open: My HR for every employee, and the HR or Telecalling pages for
            those whose roles include them.
          </p>
          <h3>Which apps someone can open</h3>
          <p>
            Each person has one JMK account. Under <strong>Administration → Accounts &amp; access</strong>,
            an administrator sees everyone and the apps they can open: HR Management, Telecalling and
            Website enquiries. Access follows the person&apos;s profile in each app until you change it there.
          </p>
          <ul>
            <li>
              <strong>Switch off</strong> an app and the person is signed out of it at once, on their
              phone and in any open browser tab. Their other apps carry on.
            </li>
            <li>
              <strong>Switch off account</strong> signs them out of everything and stops every sign-in
              until it is switched back on.
            </li>
            <li>
              <strong>Sign out everywhere</strong> ends every session without changing anything else;
              they sign in again with their password.
            </li>
          </ul>
          <p>
            Nobody can change their own access, and the main administrator&apos;s access cannot be
            switched off. Every change is in the audit log. In the portal, the apps button at the top
            right opens any of your apps in a new tab, already signed in.
          </p>
          <h3>Roles and what they may do</h3>
          <p>
            What someone may do in an app comes from their roles there. Under{' '}
            <strong>Administration → Roles &amp; permissions</strong> you see each app&apos;s roles and the
            permissions in each.
          </p>
          <ul>
            <li>
              <strong>Built-in roles</strong> match the levels people already have: Telecaller,
              Supervisor, Manager and Administrator in Telecalling; Employee, Team manager and HR admin
              in the HR app; and HR office (view or admin) for the HR pages of this portal. You can
              change what a built-in role may do; you cannot delete it.
            </li>
            <li>
              <strong>Custom roles</strong>: choose New role, tick the permissions, and optionally include
              another role&apos;s permissions. A role&apos;s &ldquo;base level&rdquo; is what the phone app shows
              the person.
            </li>
            <li>
              <strong>Giving someone roles</strong>: open them under Accounts &amp; access and choose
              Change next to the app. Until you do, they have the roles their profile gives them;
              &ldquo;Use default&rdquo; goes back to that.
            </li>
          </ul>
          <p>A change to a role applies straight away to everyone who holds it, and is in the audit log.</p>
        </section>

        {/* ------------------------------------------------------------ setup */}
        <section id="setup">
          <h2>First-time setup</h2>
          <ol>
            <li>
              <strong>Organisation:</strong> add departments and designations. Set “Attendance
              tracked from” to the go-live date, so calendars show earlier days as “Not tracked”.
              Payroll still counts them as absent; pay somebody in full if they should be paid.
            </li>
            <li>
              <strong>Workplaces:</strong> add office sites and shifts — with weekly offs and the
              day rules (e.g. 7h a full day, 3h 30m a half day, less is absent).
            </li>
            <li>
              <strong>Employees:</strong> approve sign-ups or add people; fill in each record
              (department, designation, manager, joining date) and set the attendance rule.
            </li>
            <li>
              <strong>Leave:</strong> Earned Leave needs no quota — it is credited monthly. Enter
              anyone’s opening balance with Leave → Balances → Adjust balance, record confirmation
              dates on employees still shown as on probation, and add the year’s holidays.
            </li>
            <li>
              <strong>Payroll:</strong> choose the pay cycle (calendar month, or e.g. 26th to
              25th), and add a salary structure for each employee — effective from the first
              day you want them paid from.
            </li>
          </ol>
        </section>

        {/* ---------------------------------------------------------- monthly */}
        <section id="monthly">
          <h2>Payroll: how a pay period works</h2>
          <p>
            A <strong>pay period</strong> is one salary cycle for everybody — the calendar
            month by default, or a common range such as the 26th to the 25th (Payroll → pay
            cycle). It is named after the month it ends in, so with a 26th start the
            “October” period runs 26 September to 25 October. Its dates are fixed when it is
            opened.
          </p>
          <ol>
            <li>
              <strong>Salary structures.</strong> Each employee needs one: their monthly
              earnings and deductions, effective from a date. Somebody without a structure in
              force by the period’s last day is not paid in it — the period lists them under
              <em> Not included</em>, with the reason.
            </li>
            <li>
              <strong>Open the pay period</strong> (Payroll → New pay period) any time after
              it has started.
            </li>
            <li>
              <strong>Calculate payslips</strong> as often as you like. While the period is
              still running the figures are <em>provisional</em>: they cover the days up to
              today, and the days still to come are neither paid nor counted as loss of pay
              yet. An employee who has worked today already shows as present today.
            </li>
            <li>
              <strong>After the period ends</strong>, recalculate once more and{' '}
              <strong>Approve and publish</strong>. Employees are notified and can download
              their payslips. An approved period is final — it cannot be recalculated or
              deleted — and it can only be approved from figures that cover every day.
            </li>
          </ol>
          <p>
            Loss of pay counts absent days and unpaid leave — every working day with no
            attendance and no leave is absent, including days before attendance tracking began.
            Weekly offs, holidays and paid leave are paid. To pay one employee for the whole
            period anyway, open their payslip and choose <strong>Pay in full</strong>: admins only,
            with a reason, recorded in the audit log, and undoable until the period is approved. Each shift has two day rules, judged after the day is over (a nightly
            job just after midnight): worked at least the <em>full-day</em> minimum is a full day;
            at least the <em>half-day</em> minimum is a half day (half of it loss of pay unless
            half-day leave covers it); less than that is absent. Until midnight a day shows as
            present or late, so checking out for lunch, or starting late and staying on to make up
            the hours, is never marked short early. Changing a shift’s day rules re-judges the
            finished days on it, except days in an approved pay period. For somebody who joined or left during the period, the days outside
            their employment are not paid and are shown separately from loss of pay.
          </p>
        </section>

        {/* -------------------------------------------------------- automatic */}
        <section id="automatic">
          <h2>What happens automatically</h2>
          <ul>
            <li>
              A check-out forgotten overnight is closed at zero hours, the day is marked as a
              missing punch, and the employee is asked to request a correction.
            </li>
            <li>
              Check-in and check-out reminders are written to the app’s notification inbox
              (production servers), in addition to any reminders an employee turned on in the
              app.
            </li>
            <li>
              On the 1st of each month, Earned Leave is credited for the month before (see{' '}
              <a href="#earned-leave">Earned Leave</a>).
            </li>
            <li>
              A request waiting longer than its workflow allows is escalated, and approvers with the
              HR app are notified when something needs them (see <a href="#workflows">Who approves</a>).
            </li>
            <li>Every administrative change and every approval is written to the audit log.</li>
          </ul>
        </section>

        {/* -------------------------------------------------------------- faq */}
        <section id="faq">
          <h2>Common questions</h2>
          <dl className="kb__faq">
            <dt>Somebody is missing from HR → Employees.</dt>
            <dd>
              They have no HR account yet. Telecalling accounts are separate; the person signs up
              in the HR app, or an administrator adds them with Add employee. Pending sign-ups are
              under the Pending approval tab.
            </dd>

            <dt>An office worker cannot check in.</dt>
            <dd>
              Either no workplace is set (HR → Employees → Attendance rule) or they are outside
              the radius — the app says how far away they are. For a day out of the office,
              approve a work-from-home or field-work request.
            </dd>

            <dt>Somebody did not get their Earned Leave this month.</dt>
            <dd>
              Their month had loss of pay (an absence, a half day short or unpaid leave), or they
              were on probation, confirmed part-way through it, on notice, or not employed the
              whole month. Their ledger shows every credit; add a day with Adjust balance if one
              is owed.
            </dd>

            <dt>An employee forgot their password.</dt>
            <dd>
              They can reset it themselves: <strong>Forgot password?</strong> on the sign-in screen of
              the HR app, the telecaller app or the portal emails them a 6-digit code (it expires in
              10 minutes), then they choose a new password. Or open them under HR → Employees and
              choose <strong>Reset password</strong>: type a new one or press Generate, then give it to
              them in person or by phone — it is not emailed. Either way it is their password for
              every JMK app they use, and they are signed out on every phone.
            </dd>

            <dt>What does deleting an employee do?</dt>
            <dd>
              They disappear from the employee list and are left out of the current pay period
              and every later one; approved payslips stay as they were. They are signed out and
              cannot sign in. Their pending leave, approved leave not yet started, open
              corrections and HR requests are closed, and anyone who reported to them is left
              without a manager. Their past attendance, leave and payslips are kept. The
              confirmation asks you to type their employee code first. To stop someone signing
              in for a while instead, use <strong>Switch off</strong>.
            </dd>

            <dt>An employee cannot pick a day for compensatory leave.</dt>
            <dd>
              Only finished weekly offs and holidays worked for at least the shift’s full-day
              hours, within the time limit in HR settings, are offered. A missing check-out or a
              short day means the attendance needs correcting first. A day already used, or asked
              for, is not offered again.
            </dd>

            <dt>Somebody is missing from a pay period.</dt>
            <dd>
              Look at <em>Not included</em> on the period: usually they have no salary
              structure, or it starts after the period ends. Add or correct the structure, then
              recalculate.
            </dd>

            <dt>Approve is disabled.</dt>
            <dd>
              The period has not ended yet, or its figures were calculated before it ended.
              Recalculate on or after the day after it ends, then approve.
            </dd>

            <dt>The app says “No connection”.</dt>
            <dd>
              The phone cannot reach the server. In local testing, check the development tunnel
              or the USB cable; in production, the phone’s internet connection.
            </dd>
          </dl>
        </section>
      </article>
    </main>
  );
}
