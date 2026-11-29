'use client';

import { useCallback, useState } from 'react';
import { CellActions, CellStack, DataTable, type Column } from '@/components/admin/DataTable';
import { ButtonSpinner, LoaderBlock, LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { documentTypeLabel, formatFileSize } from '@/lib/hrRequests';
import {
  DOCUMENT_CATEGORY_LABELS,
  pagesIn,
  selfServiceApi,
  type HrDocument,
  type HrDocumentScope,
} from '@/lib/selfService';
import { DateTimeCell, EmptyPanel, Pager, Tag } from '../telecalling/shared';
import { LoadError, StatusFilter, openFileLink, readFailure, readUrlEnum, readUrlParam, useLoad, useUrlParam } from './shared';

/**
 * What HR has shared: company documents everyone can read (policies, handbooks) and the
 * employee's own (letters, contracts), newest first.
 */

const PAGE_SIZE = 15;

const SCOPES: readonly { value: HrDocumentScope; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'personal', label: 'Mine' },
  { value: 'company', label: 'Company' },
];
const SCOPE_VALUES = SCOPES.map((scope) => scope.value);

export function DocumentsPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [scope, setScope] = useState<HrDocumentScope>(() => readUrlEnum('scope', SCOPE_VALUES, 'all'));
  const [page, setPage] = useState(() => Math.max(1, Number(readUrlParam('page')) || 1));
  const [openingId, setOpeningId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useUrlParam('scope', scope === 'all' ? null : scope);
  useUrlParam('page', page > 1 ? String(page) : null);

  const loader = useCallback(
    (signal: AbortSignal) => selfServiceApi.documents.list({ scope, page, pageSize: PAGE_SIZE }, signal),
    [scope, page],
  );
  const list = useLoad(loader, onUnauthorized, 'Could not load your documents.');

  const open = async (document: HrDocument) => {
    setOpeningId(document.id);
    setError(null);
    try {
      openFileLink(await selfServiceApi.documents.link(document.id));
    } catch (caught) {
      const message = readFailure(caught, onUnauthorized, 'The file could not be downloaded. Please try again.');
      if (message !== null) setError(message);
    } finally {
      setOpeningId(null);
    }
  };

  const columns: Column<HrDocument>[] = [
    {
      key: 'title',
      header: 'Document',
      render: (row) => (
        <CellStack primary={row.title} secondary={`${documentTypeLabel(row.mimeType)} · ${formatFileSize(row.sizeBytes)}`}>
          <Tag tone={row.scope === 'personal' ? 'progress' : 'neutral'}>{row.scope === 'personal' ? 'Yours' : 'Company'}</Tag>
        </CellStack>
      ),
    },
    { key: 'category', header: 'Type', width: '8rem', render: (row) => DOCUMENT_CATEGORY_LABELS[row.category] },
    { key: 'shared', header: 'Shared', width: '8rem', render: (row) => <DateTimeCell value={row.createdAt} /> },
    {
      key: 'open',
      header: '',
      width: '10rem',
      align: 'end',
      render: (row) => (
        <CellActions>
          <button
            type="button"
            className="btn btn--outline btn--sm"
            disabled={openingId === row.id}
            aria-busy={openingId === row.id || undefined}
            aria-label={`Download ${row.title}`}
            onClick={() => void open(row)}
          >
            {openingId === row.id ? <ButtonSpinner /> : <Icon name="download" size={15} />}
            Download
          </button>
        </CellActions>
      ),
    },
  ];

  return (
    <div className="mhr">
      <div className="admin-toolbar">
        <StatusFilter
          label="Show"
          value={scope}
          options={SCOPES}
          onChange={(next) => {
            setScope(next);
            setPage(1);
          }}
        />
      </div>

      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      {list.error ? <LoadError message={list.error} onRetry={list.reload} /> : null}

      {list.data === null ? (
        list.loading ? <LoaderBlock label="Loading your documents…" /> : null
      ) : list.data.total === 0 ? (
        <EmptyPanel title="No documents" message="Documents HR shares with you, or with everyone, show here." />
      ) : (
        <LoadingOverlay busy={list.loading}>
          <DataTable columns={columns} rows={list.data.items} rowKey={(row) => row.id} minWidth="44rem" caption="Your documents" />
          <Pager
            page={list.data.page}
            totalPages={pagesIn(list.data)}
            total={list.data.total}
            noun="document"
            busy={list.loading}
            onChange={setPage}
          />
        </LoadingOverlay>
      )}
    </div>
  );
}
