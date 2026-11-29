'use client';

import { useCallback, useId } from 'react';
import { LoaderBlock, LoadingOverlay } from '@/components/admin/Loader';
import { formatDateTime } from '@/lib/telecalling';
import { approvalsApi, type RecordType, type WorkflowHistoryEntry, type WorkflowTaskView, type WorkflowView } from '@/lib/selfService';
import { Tag } from '../telecalling/shared';
import { LoadError, useLoad } from './shared';

/**
 * Where a request stands in its approval steps: each stage, who it waits for, who
 * decided and what they wrote, and everything that happened, oldest first.
 *
 * Shown to the person who asked (on their own request), and to the approver deciding it.
 * One request's steps are a handful of rows the server sends whole, capped, so they are
 * shown whole rather than paged.
 */

const STAGE_LABELS: Record<WorkflowView['stages'][number]['status'], string> = {
  done: 'Done',
  current: 'Now',
  waiting: 'Next',
  skipped: 'Not needed',
};

const STAGE_TONE: Record<WorkflowView['stages'][number]['status'], 'good' | 'progress' | 'neutral'> = {
  done: 'good',
  current: 'progress',
  waiting: 'neutral',
  skipped: 'neutral',
};

const TASK_LABELS: Record<WorkflowTaskView['status'], string> = {
  pending: 'Waiting',
  approved: 'Approved',
  rejected: 'Declined',
  skipped: 'Not needed',
};

const TASK_TONE: Record<WorkflowTaskView['status'], 'progress' | 'good' | 'bad' | 'neutral'> = {
  pending: 'progress',
  approved: 'good',
  rejected: 'bad',
  skipped: 'neutral',
};

function overall(view: WorkflowView): string {
  if (view.status === 'approved') return 'Approved';
  if (view.status === 'rejected') return 'Declined';
  if (view.status === 'cancelled') return 'Cancelled';
  const stage = view.stages.find((entry) => entry.stageNo === view.currentStageNo);
  return view.stages.length > 1
    ? `Waiting at step ${view.currentStageNo} of ${view.stages.length}${stage ? `: ${stage.name}` : ''}`
    : 'Waiting for a decision';
}

function historyText(entry: WorkflowHistoryEntry): string {
  const who = entry.actorName ?? 'Someone';
  const standIn = typeof entry.meta?.standInFor === 'string' ? ` (standing in for ${entry.meta.standInFor})` : '';
  switch (entry.action) {
    case 'submitted':
      return typeof entry.meta?.onBehalfOf === 'string' ? `${who} added it for ${entry.meta.onBehalfOf}` : `${who} sent it`;
    case 'approved':
      return entry.meta?.final ? `${who} approved it${standIn}` : `${who} approved${standIn}`;
    case 'stage_completed':
      return typeof entry.meta?.next === 'string'
        ? `${who} approved${standIn}; it moved on to ${entry.meta.next}`
        : `${who} approved${standIn}; it moved to the next step`;
    case 'rejected':
      return `${who} declined it${standIn}`;
    case 'overridden':
      return entry.meta?.decision === 'reject' ? `${who} declined it directly` : `${who} approved it directly`;
    case 'cancelled':
      return 'It was cancelled';
    case 'escalated':
      return 'It was passed on after waiting';
    case 'reassigned':
      return 'It was passed on to someone who can decide it';
    case 'closed':
      return 'It was decided outside these steps';
    default:
      return who;
  }
}

/** What a person wrote is shown; the system's own lines are already said by `historyText`. */
const WRITTEN_BY_PEOPLE = new Set(['submitted', 'approved', 'stage_completed', 'rejected', 'overridden', 'cancelled']);

function viaText(task: WorkflowTaskView): string | null {
  if (task.via === 'escalation') return 'Passed on after waiting';
  if (task.via === 'fallback') return 'Asked because the usual approver could not take it';
  return null;
}

export function ApprovalProgress({
  recordType,
  recordId,
  refreshKey = 0,
  onUnauthorized,
  title = 'Approval progress',
}: {
  recordType: RecordType;
  recordId: number;
  /** Change it to load again, after the request itself changed. */
  refreshKey?: number;
  onUnauthorized: () => void;
  title?: string;
}) {
  const uid = useId();
  const loader = useCallback(
    (signal: AbortSignal) => approvalsApi.record(recordType, recordId, signal),
    // `refreshKey` is a reason to ask again even though the address is the same.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recordType, recordId, refreshKey],
  );
  const { data, loading, error, reload } = useLoad(loader, onUnauthorized, 'Could not load the approval progress.');

  return (
    <section className="tc-card hrl-card" aria-labelledby={`${uid}-title`}>
      <div className="hrl-card__head">
        <h3 className="hrl-card__title" id={`${uid}-title`}>
          {title}
        </h3>
      </div>

      {error ? <LoadError message={error} onRetry={reload} /> : null}

      {data === null ? (
        loading ? (
          <LoaderBlock label="Loading the approval progress…" minHeight="8rem" />
        ) : error ? null : (
          <p className="tc-muted">No approval steps are recorded for this request.</p>
        )
      ) : (
        <LoadingOverlay busy={loading}>
          <Steps view={data} />
        </LoadingOverlay>
      )}
    </section>
  );
}

function Steps({ view }: { view: WorkflowView }) {
  return (
    <div className="mhr-progress">
      <p className="mhr-progress__overall">{overall(view)}</p>

      <ol className="mhr-steps">
        {view.stages.map((stage) => {
          const tasks = view.tasks.filter((task) => task.stageNo === stage.stageNo);
          return (
            <li key={stage.stageNo} className="mhr-step" data-status={stage.status}>
              <span className="mhr-step__marker" aria-hidden="true">
                {stage.stageNo}
              </span>
              <div className="mhr-step__body">
                <div className="mhr-step__head">
                  <span className="mhr-step__name">{stage.name}</span>
                  <Tag tone={STAGE_TONE[stage.status]}>{STAGE_LABELS[stage.status]}</Tag>
                </div>
                {stage.decision === 'all' && tasks.length > 1 ? (
                  <p className="mhr-step__rule">Everyone listed must approve.</p>
                ) : null}
                {tasks.length > 0 ? (
                  <ul className="mhr-step__tasks">
                    {tasks.map((task) => (
                      <li key={task.id} className="mhr-task">
                        <div className="mhr-task__line">
                          <span className="mhr-task__who">{task.actedByName ?? task.approverLabel}</span>
                          <Tag tone={TASK_TONE[task.status]}>{TASK_LABELS[task.status]}</Tag>
                        </div>
                        {task.actedByName && task.actedByName !== task.approverLabel ? (
                          <span className="mhr-task__meta">For {task.approverLabel}</span>
                        ) : null}
                        {viaText(task) ? <span className="mhr-task__meta">{viaText(task)}</span> : null}
                        {task.actedAt ? (
                          <span className="mhr-task__meta">{formatDateTime(task.actedAt)}</span>
                        ) : task.status === 'pending' && task.dueAt ? (
                          <span className="mhr-task__meta">Expected by {formatDateTime(task.dueAt)}</span>
                        ) : null}
                        {task.comment ? <p className="mhr-task__comment tc-prewrap">“{task.comment}”</p> : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>

      {view.history.length > 0 ? (
        <details className="mhr-history">
          <summary>What happened ({view.history.length})</summary>
          <ol className="mhr-history__list">
            {view.history.map((entry) => (
              <li key={entry.id} className="mhr-history__item">
                <time dateTime={entry.createdAt} className="mhr-history__time">
                  {formatDateTime(entry.createdAt)}
                </time>
                <span>{historyText(entry)}</span>
                {entry.comment && WRITTEN_BY_PEOPLE.has(entry.action) ? (
                  <span className="mhr-history__comment tc-prewrap">{entry.comment}</span>
                ) : null}
              </li>
            ))}
          </ol>
        </details>
      ) : null}
    </div>
  );
}
