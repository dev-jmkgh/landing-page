'use client';

import { Fragment, useCallback, useId, useRef, useState } from 'react';
import { CellActions, CellStack, DataTable, type Column } from '@/components/admin/DataTable';
import { ButtonSpinner, LoaderBlock, LoadingOverlay } from '@/components/admin/Loader';
import { approvesByPermission, refreshApprovalsPending, useAdminAccess } from '@/components/admin/useAdminSession';
import { FormAlert } from '@/components/forms/Fields';
import { formatDateTime } from '@/lib/telecalling';
import {
  WORKFLOW_TYPES,
  WORKFLOW_TYPE_LABELS,
  approvalsApi,
  pagesIn,
  type DecisionOutcome,
  type InboxFilter,
  type InboxTask,
  type WorkflowView,
} from '@/lib/selfService';
import { DateTimeCell, EmptyPanel, Pager, Tag } from '../telecalling/shared';
import { ApprovalProgress } from './ApprovalProgress';
import { StandIns } from './StandIns';
import { HrDialog, LoadError, StatusFilter, readFailure, readUrlEnum, readUrlParam, useLoad, useUrlParam } from './shared';

/**
 * The approval inbox: every request waiting for the signed-in person — their own to
 * decide, a group's they belong to, or someone's they stand in for — oldest first, a page
 * at a time. Deciding goes through the request's approval steps, so it may move on to the
 * next step rather than finish. Below it, their stand-in for when they are away.
 */

const PAGE_SIZE = 15;
const NOTE_MAX = 500;

type Filter = InboxFilter | 'all';
const FILTERS: readonly { value: Filter; label: string }[] = [
  { value: 'all', label: 'All' },
  ...WORKFLOW_TYPES.map((type) => ({ value: type, label: WORKFLOW_TYPE_LABELS[type] })),
  // Every kind of request HR has set up with approval steps, together.
  { value: 'request', label: 'Other requests' },
];
const FILTER_VALUES = FILTERS.map((filter) => filter.value);

function whyText(task: InboxTask): string {
  if (task.reason === 'stand_in') return `Standing in for ${task.standInFor ?? 'someone'}`;
  if (task.reason === 'pool') return 'Anyone in your role';
  return 'You';
}

/** "Check-in asked for 09:00 · Check-out asked for 18:05". */
function detailsText(task: InboxTask): string {
  return task.details.map((detail) => `${detail.label} ${detail.value}`).join(' · ');
}

function stepText(task: InboxTask): string {
  return task.stageCount > 1 ? `Step ${task.stageNo} of ${task.stageCount}: ${task.stageName}` : task.stageName;
}

function outcomeText(task: InboxTask, decision: 'approve' | 'reject', outcome: DecisionOutcome, workflow: WorkflowView | null): string {
  const what = `${task.typeLabel} for ${task.subject.name}`;
  if (decision === 'reject') return `${what}: declined.`;
  if (outcome === 'stage') {
    const next = workflow?.stages.find((stage) => stage.stageNo === workflow.currentStageNo);
    return `${what}: approved. It moves on to ${next ? next.name : 'the next step'}.`;
  }
  if (outcome === 'waiting') return `${what}: approved. It still needs the others at this step.`;
  return `${what}: approved.`;
}

export function ApprovalsPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const access = useAdminAccess();
  const [type, setType] = useState<Filter>(() => readUrlEnum('type', FILTER_VALUES, 'all'));
  const [page, setPage] = useState(() => Math.max(1, Number(readUrlParam('page')) || 1));
  const [deciding, setDeciding] = useState<InboxTask | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useUrlParam('type', type === 'all' ? null : type);
  useUrlParam('page', page > 1 ? String(page) : null);

  const loader = useCallback(
    (signal: AbortSignal) =>
      approvalsApi.inbox({ page, pageSize: PAGE_SIZE, workflowType: type === 'all' ? undefined : type }, signal),
    [type, page],
  );
  const inbox = useLoad(loader, onUnauthorized, 'Could not load your approvals.');

  const decided = (task: InboxTask, decision: 'approve' | 'reject', outcome: DecisionOutcome, workflow: WorkflowView | null) => {
    setDeciding(null);
    setNotice(outcomeText(task, decision, outcome, workflow));
    // The last row of a later page: step back a page rather than show an empty one.
    if (page > 1 && inbox.data?.items.length === 1) setPage(page - 1);
    else inbox.reload();
    void refreshApprovalsPending();
  };

  const columns: Column<InboxTask>[] = [
    {
      key: 'request',
      header: 'Request',
      render: (task) => (
        <div className="mhr-task-cell">
          <CellStack
            primary={
              <button type="button" className="tc-link-button hrl-subject-link" onClick={() => setDeciding(task)}>
                {task.typeLabel}
              </button>
            }
            secondary={task.summary}
          />
          {task.details.length > 0 ? <span className="mhr-task-cell__details">{detailsText(task)}</span> : null}
          {task.requestReason ? (
            <span className="tc-note mhr-task-cell__reason" title={task.requestReason}>
              “{task.requestReason}”
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'person',
      header: 'Person',
      width: '13rem',
      render: (task) => <CellStack primary={task.subject.name} secondary={task.subject.employeeCode} />,
    },
    {
      key: 'step',
      header: 'Step',
      width: '13rem',
      render: (task) => (
        <CellStack primary={stepText(task)} secondary={whyText(task)}>
          {task.via === 'escalation' ? <Tag tone="warn">Passed on after waiting</Tag> : null}
        </CellStack>
      ),
    },
    {
      key: 'since',
      header: 'Waiting since',
      width: '9rem',
      render: (task) => (
        <CellStack primary={<DateTimeCell value={task.createdAt} />}>
          {task.dueAt ? (
            <span className={Date.parse(task.dueAt) < Date.now() ? 'tc-cell-bad' : 'tc-muted'}>
              Due {formatDateTime(task.dueAt)}
            </span>
          ) : null}
        </CellStack>
      ),
    },
    {
      key: 'actions',
      header: '',
      width: '7.5rem',
      align: 'end',
      render: (task) => (
        <CellActions>
          <button type="button" className="btn btn--primary btn--sm" onClick={() => setDeciding(task)}>
            Review
          </button>
        </CellActions>
      ),
    },
  ];

  const canName =
    access !== null && (approvesByPermission(access) || access.permissions.has('hrm.workflows.override'));

  return (
    <div className="mhr">
      <div className="admin-toolbar">
        <StatusFilter
          label="Show"
          value={type}
          options={FILTERS}
          onChange={(next) => {
            setType(next);
            setPage(1);
          }}
        />
      </div>

      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}
      {inbox.error ? <LoadError message={inbox.error} onRetry={inbox.reload} /> : null}

      {inbox.data === null ? (
        inbox.loading ? <LoaderBlock label="Loading your approvals…" /> : null
      ) : inbox.data.total === 0 ? (
        <EmptyPanel
          title="Nothing waiting for you"
          message={type === 'all' ? 'Requests that need your decision show here.' : 'Nothing of this kind. Choose All to see everything waiting.'}
        />
      ) : (
        <LoadingOverlay busy={inbox.loading}>
          <DataTable
            columns={columns}
            rows={inbox.data.items}
            rowKey={(task) => task.taskId}
            minWidth="60rem"
            caption="Requests waiting for your decision"
            onRowDoubleClick={(task) => setDeciding(task)}
            rowTitle={() => 'Double-click to review'}
          />
          <Pager
            page={inbox.data.page}
            totalPages={pagesIn(inbox.data)}
            total={inbox.data.total}
            noun="request"
            busy={inbox.loading}
            onChange={setPage}
          />
        </LoadingOverlay>
      )}

      <StandIns canName={canName} onUnauthorized={onUnauthorized} />

      {deciding ? (
        <DecideDialog task={deciding} onClose={() => setDeciding(null)} onDecided={decided} onUnauthorized={onUnauthorized} />
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Deciding                                                                    */
/* -------------------------------------------------------------------------- */

function DecideDialog({
  task,
  onClose,
  onDecided,
  onUnauthorized,
}: {
  task: InboxTask;
  onClose: () => void;
  onDecided: (task: InboxTask, decision: 'approve' | 'reject', outcome: DecisionOutcome, workflow: WorkflowView | null) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progressKey, setProgressKey] = useState(0);
  const firstName = task.subject.name.trim().split(/\s+/)[0] ?? task.subject.name;

  const decide = async (decision: 'approve' | 'reject') => {
    setBusy(decision);
    setError(null);
    try {
      const result = await approvalsApi.decide(task.taskId, decision, note);
      onDecided(task, decision, result.outcome, result.workflow);
    } catch (caught) {
      // Not their turn, their own request, or already decided: the server says which.
      const message = readFailure(caught, onUnauthorized, 'The decision could not be saved. Please try again.');
      if (message !== null) setError(message);
      setProgressKey((value) => value + 1);
    } finally {
      setBusy(null);
    }
  };

  return (
    <HrDialog
      title={`${task.typeLabel} for ${task.subject.name}`}
      eyebrow="Approval"
      sub={task.summary}
      onClose={onClose}
      initialFocus={noteRef}
      wide
    >
      <div className="tc-dialog__body">
        {error ? <FormAlert variant="error">{error}</FormAlert> : null}

        <dl className="tc-facts">
          <dt>Person</dt>
          <dd>
            {task.subject.name} ({task.subject.employeeCode})
          </dd>
          <dt>Request</dt>
          <dd>{task.summary}</dd>
          {task.details.map((detail) => (
            <Fragment key={`${detail.label}:${detail.value}`}>
              <dt>{detail.label}</dt>
              <dd>{detail.value}</dd>
            </Fragment>
          ))}
          <dt>Reason</dt>
          <dd className="tc-prewrap">{task.requestReason ?? <span className="tc-muted">None given</span>}</dd>
          <dt>Step</dt>
          <dd>{stepText(task)}</dd>
          <dt>Why you</dt>
          <dd>{whyText(task)}</dd>
          <dt>Waiting since</dt>
          <dd>{formatDateTime(task.createdAt)}</dd>
        </dl>

        <ApprovalProgress
          recordType={task.recordType}
          recordId={task.recordId}
          refreshKey={progressKey}
          onUnauthorized={onUnauthorized}
          title="Progress so far"
        />

        <div className="field">
          <label className="field__label" htmlFor={`${uid}-note`}>
            Note to {firstName} (optional)
          </label>
          <textarea
            ref={noteRef}
            id={`${uid}-note`}
            className="textarea tc-textarea--short"
            maxLength={NOTE_MAX}
            value={note}
            disabled={busy !== null}
            placeholder="Shown with your decision. Say why if you decline."
            onChange={(event) => setNote(event.target.value)}
          />
          <p className="field__hint">{NOTE_MAX - note.length} characters left.</p>
        </div>
      </div>

      <div className="tc-dialog__foot">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy !== null}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn--primary btn--danger"
          disabled={busy !== null}
          aria-busy={busy === 'reject' || undefined}
          onClick={() => void decide('reject')}
        >
          {busy === 'reject' ? <ButtonSpinner /> : null}
          Decline
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={busy !== null}
          aria-busy={busy === 'approve' || undefined}
          onClick={() => void decide('approve')}
        >
          {busy === 'approve' ? <ButtonSpinner /> : null}
          Approve
        </button>
      </div>
    </HrDialog>
  );
}
