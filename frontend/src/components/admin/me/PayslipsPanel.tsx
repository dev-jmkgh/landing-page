'use client';

import { useCallback, useState } from 'react';
import { CellActions, CellStack, DataTable, type Column } from '@/components/admin/DataTable';
import { ButtonSpinner, LoaderBlock, LoadingOverlay } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { formatDays, formatInr, formatPeriodRange, monthLabel } from '@/lib/hrPayroll';
import { pagesIn, selfServiceApi, type PayslipSummary } from '@/lib/selfService';
import { EmptyPanel, Pager } from '../telecalling/shared';
import { LoadError, openFileLink, readFailure, readUrlParam, useLoad, useUrlParam } from './shared';

/**
 * The employee's payslips, newest month first, each with a PDF to download. Only payslips
 * HR has approved are here; one still being checked does not show until it is final.
 */

const PAGE_SIZE = 12;

export function PayslipsPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [page, setPage] = useState(() => Math.max(1, Number(readUrlParam('page')) || 1));
  const [downloading, setDownloading] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useUrlParam('page', page > 1 ? String(page) : null);

  const loader = useCallback(
    (signal: AbortSignal) => selfServiceApi.payslips.list({ page, pageSize: PAGE_SIZE }, signal),
    [page],
  );
  const list = useLoad(loader, onUnauthorized, 'Could not load your payslips.');

  const download = async (payslip: PayslipSummary) => {
    setDownloading(payslip.id);
    setError(null);
    try {
      // A fresh link every time: each is good for a few minutes only.
      openFileLink(await selfServiceApi.payslips.link(payslip.id));
    } catch (caught) {
      const message = readFailure(caught, onUnauthorized, 'The payslip could not be downloaded. Please try again.');
      if (message !== null) setError(message);
    } finally {
      setDownloading(null);
    }
  };

  const columns: Column<PayslipSummary>[] = [
    {
      key: 'month',
      header: 'Month',
      render: (row) => <CellStack primary={monthLabel(row.period)} secondary={formatPeriodRange(row.periodStart, row.periodEnd)} />,
    },
    {
      key: 'days',
      header: 'Paid days',
      width: '9rem',
      align: 'end',
      render: (row) => (
        <CellStack
          primary={formatDays(row.paidDays)}
          secondary={row.lopDays > 0 ? `${formatDays(row.lopDays)} loss of pay` : undefined}
        />
      ),
    },
    { key: 'gross', header: 'Gross', width: '9rem', align: 'end', render: (row) => formatInr(row.grossEarnings) },
    { key: 'deductions', header: 'Deductions', width: '9rem', align: 'end', render: (row) => formatInr(row.totalDeductions) },
    {
      key: 'net',
      header: 'Net pay',
      width: '9rem',
      align: 'end',
      render: (row) => <strong>{formatInr(row.netPay)}</strong>,
    },
    {
      key: 'pdf',
      header: '',
      width: '9rem',
      align: 'end',
      render: (row) => (
        <CellActions>
          <button
            type="button"
            className="btn btn--outline btn--sm"
            disabled={downloading === row.id}
            aria-busy={downloading === row.id || undefined}
            aria-label={`Download the payslip for ${monthLabel(row.period)}`}
            onClick={() => void download(row)}
          >
            {downloading === row.id ? <ButtonSpinner /> : <Icon name="download" size={15} />}
            PDF
          </button>
        </CellActions>
      ),
    },
  ];

  return (
    <div className="mhr">
      {error ? <FormAlert variant="error">{error}</FormAlert> : null}
      {list.error ? <LoadError message={list.error} onRetry={list.reload} /> : null}

      {list.data === null ? (
        list.loading ? <LoaderBlock label="Loading your payslips…" /> : null
      ) : list.data.total === 0 ? (
        <EmptyPanel title="No payslips yet" message="Your payslip shows here once HR has finalised the month's pay." />
      ) : (
        <LoadingOverlay busy={list.loading}>
          <DataTable columns={columns} rows={list.data.items} rowKey={(row) => row.id} minWidth="56rem" caption="Your payslips" />
          <Pager
            page={list.data.page}
            totalPages={pagesIn(list.data)}
            total={list.data.total}
            noun="payslip"
            busy={list.loading}
            onChange={setPage}
          />
        </LoadingOverlay>
      )}
    </div>
  );
}
