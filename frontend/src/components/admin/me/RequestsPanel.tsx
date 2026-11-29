'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useDialogs } from '@/components/admin/ConfirmDialog';
import { CellStack, DataTable, type Column } from '@/components/admin/DataTable';
import { ButtonSpinner, LoaderBlock, LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { formatCalendarDate } from '@/lib/hrLeave';
import { formatFileSize } from '@/lib/hrRequests';
import { formatDate, formatDateTime } from '@/lib/telecalling';
import {
  PROFILE_FIELDS,
  PROFILE_FIELD_LABELS,
  REQUEST_STATUS_LABELS,
  isActiveRequest,
  pagesIn,
  selfServiceApi,
  type HrDocument,
  type HrRequest,
  type HrRequestComment,
  type Page,
} from '@/lib/selfService';
import { AnswerList } from '../hr/requests/RequestForm';
import { DateTimeCell, EmptyPanel, Pager, Tag } from '../telecalling/shared';
import { ApprovalProgress } from './ApprovalProgress';
import { NewRequestDialog } from './NewRequestDialog';
import {
  AddedBy,
  DetailHead,
  Fact,
  LoadError,
  RequestStatusTag,
  StatusFilter,
  isAbort,
  openFileLink,
  readFailure,
  readUrlEnum,
  readUrlId,
  readUrlParam,
  useLoad,
  useUrlParam,
} from './shared';

/**
 * HR requests: a letter, a question about pay, a change to personal details, or one of the
 * kinds HR has set up (an advance, a laptop) — the employee's own, a page at a time, each
 * with its conversation with HR and, when its kind is approved first, its approval progress.
 */

const PAGE_SIZE = 15;
/** The detail brings the timeline's first page at this size, so later pages line up. */
const TIMELINE_PAGE_SIZE = 20;
const COMMENT_MAX = 2000;

type Filter = 'active' | 'closed' | 'all';
const FILTERS: readonly { value: Filter; label: string }[] = [
  { value: 'active', label: 'Open' },
  { value: 'closed', label: 'Closed' },
  { value: 'all', label: 'All' },
];
const FILTER_VALUES = FILTERS.map((filter) => filter.value);

export function RequestsPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [status, setStatus] = useState<Filter>(() => readUrlEnum('status', FILTER_VALUES, 'active'));
  const [page, setPage] = useState(() => Math.max(1, Number(readUrlParam('page')) || 1));
  const [openId, setOpenId] = useState<number | null>(() => readUrlId('request'));
  const [creating, setCreating] = useState(() => readUrlParam('new') === '1');
  const [notice, setNotice] = useState<string | null>(null);

  useUrlParam('status', status === 'active' ? null : status);
  useUrlParam('page', page > 1 ? String(page) : null);
  useUrlParam('request', openId === null ? null : String(openId));
  useUrlParam('new', creating ? '1' : null);

  const loader = useCallback(
    (signal: AbortSignal) => selfServiceApi.requests.list({ status, page, pageSize: PAGE_SIZE }, signal),
    [status, page],
  );
  const list = useLoad(loader, onUnauthorized, 'Could not load your requests.');

  const columns: Column<HrRequest>[] = [
    {
      key: 'subject',
      header: 'Request',
      render: (row) => (
        <CellStack
          primary={
            <button type="button" className="tc-link-button hrl-subject-link" onClick={() => setOpenId(row.id)}>
              {row.subject}
            </button>
          }
          secondary={row.typeName}
        >
          <AddedBy via={row.createdVia} name={row.createdByName} />
        </CellStack>
      ),
    },
    { key: 'status', header: 'Status', width: '10.5rem', render: (row) => <RequestStatusTag status={row.status} /> },
    {
      key: 'comments',
      header: 'Messages',
      width: '6rem',
      align: 'end',
      render: (row) => (row.commentCount > 0 ? row.commentCount : <span className="tc-muted">—</span>),
    },
    { key: 'activity', header: 'Last activity', width: '9rem', render: (row) => <DateTimeCell value={row.lastActivityAt} /> },
  ];

  if (openId !== null) {
    return (
      <RequestView
        id={openId}
        sentNotice={notice}
        onBack={() => {
          setOpenId(null);
          setNotice(null);
          list.reload();
        }}
        onUnauthorized={onUnauthorized}
      />
    );
  }

  return (
    <div className="mhr">
      <div className="admin-toolbar">
        <StatusFilter
          label="Show"
          value={status}
          options={FILTERS}
          onChange={(next) => {
            setStatus(next);
            setPage(1);
          }}
        />
        <button type="button" className="btn btn--primary" onClick={() => setCreating(true)}>
          <Icon name="add" size={16} />
          New request
        </button>
      </div>

      {list.error ? <LoadError message={list.error} onRetry={list.reload} /> : null}

      {list.data === null ? (
        list.loading ? <LoaderBlock label="Loading your requests…" /> : null
      ) : list.data.total === 0 ? (
        <EmptyPanel
          title={status === 'active' ? 'Nothing open' : 'Nothing here'}
          message={
            status === 'active'
              ? 'Need a letter, a change to your details, or help with pay? Raise a request and HR answers here.'
              : 'Choose All to see every request.'
          }
        />
      ) : (
        <LoadingOverlay busy={list.loading}>
          <DataTable
            columns={columns}
            rows={list.data.items}
            rowKey={(row) => row.id}
            minWidth="44rem"
            caption="Your HR requests"
            onRowDoubleClick={(row) => setOpenId(row.id)}
            rowTitle={() => 'Double-click to open'}
          />
          <Pager
            page={list.data.page}
            totalPages={pagesIn(list.data)}
            total={list.data.total}
            noun="request"
            busy={list.loading}
            onChange={setPage}
          />
        </LoadingOverlay>
      )}

      {creating ? (
        <NewRequestDialog
          onClose={() => setCreating(false)}
          onCreated={(request, deduplicated) => {
            setCreating(false);
            setNotice(
              deduplicated
                ? 'That request was already sent.'
                : request.status === 'pending'
                  ? 'Sent. It is approved first — you can follow it here, and you are told in the HR app when it is decided.'
                  : 'Sent. HR will answer here, and you are told in the HR app.',
            );
            setOpenId(request.id);
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* One request                                                                 */
/* -------------------------------------------------------------------------- */

function RequestView({
  id,
  sentNotice,
  onBack,
  onUnauthorized,
}: {
  id: number;
  sentNotice: string | null;
  onBack: () => void;
  onUnauthorized: () => void;
}) {
  const dialogs = useDialogs();
  const loader = useCallback((signal: AbortSignal) => selfServiceApi.requests.detail(id, signal), [id]);
  const { data, loading, error, reload, setData } = useLoad(loader, onUnauthorized, 'Could not load this request.');
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(sentNotice);
  /** Bumped after a cancel: the approval progress is read again. */
  const [progressKey, setProgressKey] = useState(0);

  const cancel = async () => {
    const pending = data?.request.status === 'pending';
    const confirmed = await dialogs.confirm({
      title: 'Cancel this request?',
      message: pending
        ? 'It is withdrawn from approval. You cannot reopen it, but you can raise a new request at any time.'
        : 'HR will stop working on it. You cannot reopen it, but you can raise a new request at any time.',
      confirmLabel: 'Cancel request',
      cancelLabel: 'Keep it',
      danger: true,
    });
    if (!confirmed) return;

    setCancelling(true);
    setActionError(null);
    try {
      const request = await selfServiceApi.requests.cancel(id);
      setData((current) => (current ? { ...current, request } : current));
      setNotice('Cancelled.');
      setProgressKey((value) => value + 1);
    } catch (caught) {
      const message = readFailure(caught, onUnauthorized, 'It could not be cancelled. Please try again.');
      if (message !== null) setActionError(message);
    } finally {
      setCancelling(false);
    }
  };

  if (!data) {
    return (
      <div className="hrl-detail">
        <DetailHead backLabel="All my requests" onBack={onBack} title="Request" />
        {error ? <LoadError message={error} onRetry={reload} /> : loading ? <LoaderBlock label="Loading the request…" /> : null}
      </div>
    );
  }

  const { request } = data;
  const active = isActiveRequest(request.status);
  const changes = request.payload
    ? PROFILE_FIELDS.filter((field) => request.payload && Object.prototype.hasOwnProperty.call(request.payload, field))
    : [];

  return (
    <div className="hrl-detail">
      <DetailHead
        backLabel="All my requests"
        onBack={onBack}
        eyebrow={request.typeName}
        title={request.subject}
        tags={
          <>
            <RequestStatusTag status={request.status} />
            <AddedBy via={request.createdVia} name={request.createdByName} />
          </>
        }
        actions={
          request.canCancel ? (
            <button
              type="button"
              className="btn btn--outline btn--sm"
              disabled={cancelling}
              aria-busy={cancelling || undefined}
              onClick={() => void cancel()}
            >
              {cancelling ? <ButtonSpinner /> : null}
              Cancel request
            </button>
          ) : null
        }
      />

      {notice ? <FormAlert variant="success">{notice}</FormAlert> : null}
      {actionError ? <FormAlert variant="error">{actionError}</FormAlert> : null}
      {error ? <LoadError message={error} onRetry={reload} /> : null}

      <div className="hrl-detail__grid">
        <div className="hrl-detail__main">
          <section className="tc-card hrl-card" aria-label="The request">
            <AnswerList answers={request.answers} />
            {request.details ? <p className="tc-prewrap hrl-detail__details">{request.details}</p> : null}
            {changes.length > 0 ? (
              <div className="hrl-card__section">
                <h3 className="tc-dialog__section-title">Details to change</h3>
                <dl className="tc-facts">
                  {changes.map((field) => {
                    const value = request.payload?.[field];
                    return (
                      <Fact key={field} label={PROFILE_FIELD_LABELS[field]}>
                        {value === null || value === undefined || value === ''
                          ? 'Remove it'
                          : field === 'dateOfBirth'
                            ? formatCalendarDate(value)
                            : value}
                      </Fact>
                    );
                  })}
                </dl>
              </div>
            ) : null}
            <dl className="tc-facts">
              <Fact label="Sent">{formatDateTime(request.createdAt)}</Fact>
              {request.resolvedAt ? (
                <Fact label={REQUEST_STATUS_LABELS[request.status]}>
                  {formatDateTime(request.resolvedAt)}
                  {request.resolvedByName ? ` by ${request.resolvedByName}` : ''}
                </Fact>
              ) : null}
              {request.resolutionNote ? (
                <Fact label={request.hasApproval ? 'Note with the decision' : "HR's note"}>
                  <span className="tc-prewrap">{request.resolutionNote}</span>
                </Fact>
              ) : null}
            </dl>
          </section>

          {request.hasApproval ? (
            <ApprovalProgress
              recordType="hr_request"
              recordId={request.id}
              refreshKey={progressKey}
              onUnauthorized={onUnauthorized}
            />
          ) : null}

          <Timeline
            requestId={request.id}
            initial={data.comments}
            canComment={active}
            onCommented={(updated) => setData((current) => (current ? { ...current, request: updated } : current))}
            onUnauthorized={onUnauthorized}
          />
        </div>

        <div className="hrl-detail__aside">
          <RequestDocuments documents={data.documents} total={data.documentsTotal} onUnauthorized={onUnauthorized} />
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */

const AUTHOR_LABELS: Record<HrRequestComment['authorType'], string> = {
  employee: 'You',
  admin: 'HR',
  system: 'Update',
};

function Timeline({
  requestId,
  initial,
  canComment,
  onCommented,
  onUnauthorized,
}: {
  requestId: number;
  initial: Page<HrRequestComment>;
  canComment: boolean;
  onCommented: (request: HrRequest) => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const [data, setData] = useState(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const goTo = useCallback(
    async (page: number) => {
      abort.current?.abort();
      const controller = new AbortController();
      abort.current = controller;
      setLoading(true);
      setError(null);
      try {
        setData(await selfServiceApi.requests.comments(requestId, { page, pageSize: TIMELINE_PAGE_SIZE }, controller.signal));
      } catch (caught) {
        if (isAbort(caught)) return;
        const message = readFailure(caught, onUnauthorized, 'Could not load the replies.');
        if (message !== null) setError(message);
      } finally {
        if (abort.current === controller) setLoading(false);
      }
    },
    [requestId, onUnauthorized],
  );

  useEffect(() => () => abort.current?.abort(), []);

  const send = async () => {
    const text = body.trim();
    if (!text) {
      setSendError('Write something first.');
      return;
    }
    setSending(true);
    setSendError(null);
    try {
      const result = await selfServiceApi.requests.comment(requestId, text);
      setBody('');
      onCommented(result.request);
      // The new entry is the last one.
      if (!result.deduplicated) void goTo(pagesIn({ total: data.total + 1, pageSize: TIMELINE_PAGE_SIZE }));
    } catch (caught) {
      const message = readFailure(caught, onUnauthorized, 'It could not be sent. Please try again.');
      if (message !== null) setSendError(message);
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="tc-card hrl-card" aria-labelledby={`${uid}-title`}>
      <div className="hrl-card__head">
        <h3 className="hrl-card__title" id={`${uid}-title`}>
          Conversation
        </h3>
        <span className="tc-lead-card__count">{data.total}</span>
      </div>

      {error ? <LoadError message={error} onRetry={() => void goTo(data.page)} /> : null}

      {data.total === 0 ? (
        <p className="tc-muted">No replies yet.</p>
      ) : (
        <LoadingOverlay busy={loading}>
          <ol className="hrl-timeline" aria-label="Conversation, oldest first">
            {data.items.map((entry) => (
              <li key={entry.id} className={`hrl-timeline__item hrl-timeline__item--${entry.authorType}`}>
                <div className="hrl-timeline__meta">
                  <Tag tone={entry.authorType === 'admin' ? 'progress' : 'neutral'}>{AUTHOR_LABELS[entry.authorType]}</Tag>
                  {entry.authorName && entry.authorType !== 'employee' ? (
                    <span className="hrl-timeline__author">{entry.authorName}</span>
                  ) : null}
                  <time dateTime={entry.createdAt}>{formatDateTime(entry.createdAt)}</time>
                </div>
                {entry.statusTo ? (
                  <p className="hrl-timeline__status">
                    Marked <strong>{REQUEST_STATUS_LABELS[entry.statusTo]}</strong>
                  </p>
                ) : null}
                {entry.body ? <p className="tc-prewrap hrl-timeline__body">{entry.body}</p> : null}
              </li>
            ))}
          </ol>
        </LoadingOverlay>
      )}

      {data.total > data.pageSize ? (
        <Pager
          page={data.page}
          totalPages={pagesIn(data)}
          total={data.total}
          noun="entry"
          nounPlural="entries"
          busy={loading}
          onChange={(page) => void goTo(page)}
        />
      ) : null}

      {canComment ? (
        <form
          className="hrl-reply"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <div className={`field${sendError ? ' field--invalid' : ''}`}>
            <label className="field__label" htmlFor={`${uid}-reply`}>
              Add a reply
            </label>
            <textarea
              id={`${uid}-reply`}
              className="textarea tc-textarea--short"
              maxLength={COMMENT_MAX}
              value={body}
              disabled={sending}
              aria-invalid={sendError ? true : undefined}
              aria-describedby={`${uid}-reply-hint`}
              onChange={(event) => {
                setBody(event.target.value);
                setSendError(null);
              }}
            />
            <p
              className={sendError ? 'field__error' : 'field__hint'}
              id={`${uid}-reply-hint`}
              role={sendError ? 'alert' : undefined}
            >
              {sendError ?? `HR sees it with your request. ${COMMENT_MAX - body.length} characters left.`}
            </p>
          </div>
          <button type="submit" className="btn btn--primary" disabled={sending} aria-busy={sending || undefined}>
            {sending ? <ButtonSpinner /> : null}
            Send reply
          </button>
        </form>
      ) : (
        <p className="hrl-card__foot-note">This request is closed, so nothing more can be added.</p>
      )}
    </section>
  );
}

function RequestDocuments({
  documents,
  total,
  onUnauthorized,
}: {
  documents: HrDocument[];
  total: number;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const [openingId, setOpeningId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const open = async (document: HrDocument) => {
    setOpeningId(document.id);
    setError(null);
    try {
      openFileLink(await selfServiceApi.documents.link(document.id));
    } catch (caught) {
      const message = readFailure(caught, onUnauthorized, 'The file could not be opened. Please try again.');
      if (message !== null) setError(message);
    } finally {
      setOpeningId(null);
    }
  };

  return (
    <section className="tc-card hrl-card" aria-labelledby={`${uid}-title`}>
      <div className="hrl-card__head">
        <h3 className="hrl-card__title" id={`${uid}-title`}>
          Documents
        </h3>
        <span className="tc-lead-card__count">{total}</span>
      </div>
      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      {documents.length === 0 ? (
        <p className="tc-muted">HR has not shared a document on this request.</p>
      ) : (
        <ul className="hrl-doc-list">
          {documents.map((document) => (
            <li key={document.id} className="hrl-doc-list__item">
              <CellStack
                primary={document.title}
                secondary={`${formatFileSize(document.sizeBytes)} · ${formatDate(document.createdAt)}`}
              />
              <button
                type="button"
                className="btn btn--outline btn--sm"
                disabled={openingId === document.id}
                aria-busy={openingId === document.id || undefined}
                onClick={() => void open(document)}
              >
                {openingId === document.id ? <ButtonSpinner /> : <Icon name="download" size={15} />}
                Download
              </button>
            </li>
          ))}
        </ul>
      )}
      {total > documents.length ? (
        <p className="hrl-card__foot-note">The rest are under Documents.</p>
      ) : null}
    </section>
  );
}
