'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Loader } from '@/components/admin/Loader';
import { Icon } from '@/components/ui/Icon';
import { ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/telecalling';
import {
  approvalsApi,
  pendingApprovers,
  type RecordType,
  type StageStatus,
  type WorkflowHistoryEntry,
  type WorkflowStatus,
  type WorkflowView,
} from '@/lib/hrWorkflow';
import { Tag } from '../../telecalling/shared';
import { isAbort } from '../people/shared';

/**
 * "Approval progress" for one request, in the dialogs HR decides from: its stages as
 * steps, who the current one waits for, and what has happened so far.
 *
 * The decision itself stays with the dialog. This block says whether the decision is HR's
 * to make now — on their own task, or outside the workflow (override) — or whom the request
 * is waiting for instead, so a refusal is no surprise.
 *
 * `refreshKey` reloads it: after a stage was approved, or a decision was refused because
 * the request moved on in the meantime. `onView` hands the loaded progress to the dialog,
 * which uses it to say "Approve this stage" rather than "Approve".
 */

const WORKFLOW_STATUS: Record<WorkflowStatus, { label: string; tone: 'progress' | 'good' | 'bad' | 'neutral' }> = {
  in_progress: { label: 'In progress', tone: 'progress' },
  approved: { label: 'Approved', tone: 'good' },
  rejected: { label: 'Rejected', tone: 'bad' },
  cancelled: { label: 'Withdrawn', tone: 'neutral' },
};

const STAGE_STATUS: Record<StageStatus, string> = {
  done: 'Done',
  current: 'Now',
  waiting: 'Later',
  skipped: 'Not needed',
};

/** How many history lines a compact block shows before "Show all". */
const COMPACT_HISTORY = 3;

export function WorkflowProgress({
  recordType,
  recordId,
  refreshKey = 0,
  compact = false,
  onView,
  onUnauthorized,
}: {
  recordType: RecordType;
  recordId: number;
  refreshKey?: number;
  /** Fewer history lines until asked — for a small confirm dialog. */
  compact?: boolean;
  onView?: (view: WorkflowView | null) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const [view, setView] = useState<WorkflowView | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const onViewRef = useRef(onView);
  useEffect(() => {
    onViewRef.current = onView;
  });

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    approvalsApi
      .record(recordType, recordId, controller.signal)
      .then((result) => {
        setView(result);
        onViewRef.current?.(result);
      })
      .catch((caught: unknown) => {
        if (isAbort(caught)) return;
        if (caught instanceof ApiError && caught.status === 401) {
          onUnauthorized();
          return;
        }
        // Advice only: the decision can still be made, and the server checks it anyway.
        setError(
          caught instanceof ApiError && (caught.status === 403 || caught.status === 404)
            ? 'The approval steps for this request are not shown to your account.'
            : 'The approval steps could not be loaded.',
        );
        onViewRef.current?.(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [recordType, recordId, refreshKey, onUnauthorized]);

  const titleId = `${uid}-title`;

  return (
    <section className="tc-dialog__section hrw-progress" aria-labelledby={titleId} aria-busy={loading || undefined}>
      <h3 className="tc-dialog__section-title" id={titleId}>
        Approval progress
      </h3>

      {view === undefined ? (
        loading ? (
          <Loader inline size="sm" label="Loading the approval steps…" />
        ) : (
          <p className="tc-dialog__note">{error}</p>
        )
      ) : view === null ? (
        <p className="tc-dialog__note">{error ?? 'No approval steps are recorded for this request.'}</p>
      ) : (
        <ProgressBody view={view} compact={compact} showAll={showAll} onShowAll={() => setShowAll(true)} />
      )}
    </section>
  );
}

function ProgressBody({
  view,
  compact,
  showAll,
  onShowAll,
}: {
  view: WorkflowView;
  compact: boolean;
  showAll: boolean;
  onShowAll: () => void;
}) {
  const status = WORKFLOW_STATUS[view.status];
  const inProgress = view.status === 'in_progress';
  const history = compact && !showAll ? view.history.slice(-COMPACT_HISTORY) : view.history;
  const hidden = view.history.length - history.length;
  const stageName = (stageNo: number | null) =>
    stageNo === null ? null : (view.stages.find((stage) => stage.stageNo === stageNo)?.name ?? null);

  return (
    <>
      <p className="hrw-progress__meta">
        <span className="hrw-progress__name">{view.workflowName}</span>
        {view.version !== null && view.version > 0 ? <span className="tc-muted">version {view.version}</span> : null}
        <Tag tone={status.tone}>{status.label}</Tag>
      </p>

      <ol className="hrw-steps">
        {view.stages.map((stage) => {
          const tasks = view.tasks.filter((task) => task.stageNo === stage.stageNo);
          const approved = tasks.filter((task) => task.status === 'approved');
          const rejected = tasks.find((task) => task.status === 'rejected');
          const waiting = stage.status === 'current' ? pendingApprovers(view, stage.stageNo) : [];
          const due = tasks.find((task) => task.status === 'pending' && task.dueAt && task.via !== 'escalation')?.dueAt;
          const escalated = tasks.some((task) => task.via === 'escalation');
          const fallback = tasks.some((task) => task.via === 'fallback');
          // The stage the request ended at, without being approved there: rejected or withdrawn.
          const endedHere = !inProgress && stage.stageNo === view.currentStageNo && stage.status === 'skipped';
          const stateLabel =
            endedHere && view.status === 'rejected'
              ? 'Rejected'
              : endedHere && view.status === 'cancelled'
                ? 'Withdrawn'
                : STAGE_STATUS[stage.status];

          return (
            <li key={stage.stageNo} className="hrw-step" data-status={stage.status}>
              <span className="hrw-step__dot" aria-hidden="true">
                {stage.status === 'done' ? <Icon name="check" size={13} /> : stage.stageNo}
              </span>
              <div className="hrw-step__body">
                <p className="hrw-step__head">
                  <span className="hrw-step__name">{stage.name}</span>
                  <span className="hrw-step__state">
                    <span className="sr-only">Stage {stage.stageNo}: </span>
                    {stateLabel}
                  </span>
                </p>
                <p className="hrw-step__detail">
                  {stage.status === 'current' && inProgress ? (
                    <>
                      Waiting for {waiting.length > 0 ? waiting.join(stage.decision === 'all' ? ' and ' : ' or ') : 'an approver'}
                      {stage.decision === 'all' && waiting.length > 1 ? ' (everyone must approve)' : ''}.
                      {approved.length > 0
                        ? ` Approved so far by ${approved.map((task) => task.actedByName ?? task.approverLabel).join(', ')}.`
                        : ''}
                      {due ? ` Escalates if still waiting at ${formatDateTime(due)}.` : ''}
                      {escalated ? ' Escalated: more approvers were asked.' : ''}
                      {fallback ? ' Nobody named for this stage could take it, so it went to the fallback.' : ''}
                    </>
                  ) : stage.status === 'done' ? (
                    approved.length > 0 ? (
                      `Approved by ${approved
                        .map((task) => `${task.actedByName ?? task.approverLabel}${task.actedAt ? `, ${formatDateTime(task.actedAt)}` : ''}`)
                        .join('; ')}.`
                    ) : (
                      'Decided outside the workflow.'
                    )
                  ) : rejected ? (
                    `Rejected by ${rejected.actedByName ?? rejected.approverLabel}${
                      rejected.actedAt ? `, ${formatDateTime(rejected.actedAt)}` : ''
                    }.`
                  ) : endedHere && view.status === 'rejected' ? (
                    'Rejected outside the workflow.'
                  ) : endedHere && view.status === 'cancelled' ? (
                    'The request was withdrawn.'
                  ) : stage.decision === 'all' ? (
                    'Everyone named must approve.'
                  ) : (
                    'One approver is enough.'
                  )}
                </p>
              </div>
            </li>
          );
        })}
      </ol>

      {inProgress ? (
        <p className="hrw-progress__you" data-tone={view.canAct ?? 'none'}>
          <Icon name="info" size={15} />
          {view.canAct === 'task'
            ? 'It is waiting for you at this stage.'
            : view.canAct === 'override'
              ? 'It is not waiting for you, but you can decide it outside its workflow: your decision is final and ends the steps still open.'
              : `It is not waiting for you${
                  pendingApprovers(view).length > 0 ? ` — it is waiting for ${pendingApprovers(view).join(' or ')}` : ''
                }.`}
        </p>
      ) : null}

      {view.history.length > 0 ? (
        <div className="hrw-history">
          <p className="hrw-history__title">What has happened</p>
          <ol className="hrw-history__list">
            {history.map((entry) => (
              <li key={entry.id} className="hrw-history__item">
                <span className="hrw-history__when">{formatDateTime(entry.createdAt)}</span>
                <span className="hrw-history__what">
                  {historyLine(entry, stageName(entry.stageNo))}
                  {entry.comment && entry.action !== 'escalated' && entry.action !== 'reassigned' && entry.action !== 'closed' ? (
                    <span className="hrw-history__comment">“{entry.comment}”</span>
                  ) : null}
                </span>
              </li>
            ))}
          </ol>
          {hidden > 0 ? (
            <button type="button" className="tc-text-button" onClick={onShowAll}>
              Show the {hidden} earlier {hidden === 1 ? 'line' : 'lines'}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** One history entry as a sentence. */
function historyLine(entry: WorkflowHistoryEntry, stage: string | null): string {
  const who = entry.actorName ?? 'Someone';
  const meta = entry.meta ?? {};
  const at = stage ? ` at “${stage}”` : '';
  const standIn = typeof meta.standInFor === 'string' ? ` (standing in for ${meta.standInFor})` : '';

  switch (entry.action) {
    case 'submitted': {
      const onBehalf = typeof meta.onBehalfOf === 'string' ? ` for ${meta.onBehalfOf}` : '';
      const workflow = typeof meta.workflow === 'string' ? ` — “${meta.workflow}” applies` : '';
      return `${who} raised the request${onBehalf}${workflow}.`;
    }
    case 'approved': {
      if (meta.final === true) return `${who} approved it${standIn}${at}. The request is approved.`;
      const others = typeof meta.waitingFor === 'number' && meta.waitingFor > 0 ? meta.waitingFor : 0;
      return `${who} approved${standIn}${at}${
        others > 0 ? `; ${others} more ${others === 1 ? 'approval is' : 'approvals are'} needed at this stage` : ''
      }.`;
    }
    case 'stage_completed': {
      const next = typeof meta.next === 'string' ? ` It moved on to “${meta.next}”.` : '';
      return `${who} approved${standIn}${at}.${next}`;
    }
    case 'rejected':
      return `${who} rejected it${standIn}${at}.`;
    case 'overridden': {
      const decision = meta.decision === 'reject' ? 'rejected' : 'approved';
      const stageName = typeof meta.stage === 'string' ? ` at “${meta.stage}”` : at;
      return `${who} ${decision} it outside its workflow${stageName}.`;
    }
    case 'escalated': {
      const to = asStrings(meta.to);
      return `Escalated${at}: ${entry.comment ?? 'it waited too long'}${to.length > 0 ? ` ${to.join(', ')} ${to.length === 1 ? 'was' : 'were'} asked as well.` : ''}`;
    }
    case 'reassigned': {
      const to = asStrings(meta.to);
      return `Nobody named${at} could take it, so it went to ${to.length > 0 ? to.join(', ') : 'the fallback'}.`;
    }
    case 'cancelled':
      return `${entry.actorName ?? 'The employee'} withdrew the request.`;
    case 'closed':
      return entry.comment ?? 'The request was decided outside its workflow.';
    default:
      return `${who}: ${entry.action.replace(/_/g, ' ')}${at}.`;
  }
}
