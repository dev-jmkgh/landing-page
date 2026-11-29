'use client';

import { useEffect, useId, useState } from 'react';
import { Loader } from '@/components/admin/Loader';
import { FormAlert } from '@/components/forms/Fields';
import { Icon } from '@/components/ui/Icon';
import { hierarchyAdminApi, managerLevelLabel, type ChainLink } from '@/lib/hrWorkflow';
import { Tag } from '../../telecalling/shared';
import { readFailure } from '../leave/shared';
import { isAbort } from '../people/shared';

/**
 * One person's reporting line upwards: their reporting manager, that manager's manager,
 * and so on to the top. The levels are the ones a workflow's "a manager further up" counts.
 * Someone who cannot act on approvals now (switched off, no account) is marked: a workflow
 * skips them and asks the stage's fallback instead.
 */
export function ChainCard({
  person: given,
  onClose,
  onUnauthorized,
}: {
  /** Without a name (opened from a link), the server's answer names them. */
  person: { userId: number; name?: string; employeeCode?: string };
  onClose: () => void;
  onUnauthorized: () => void;
}) {
  const uid = useId();
  const [chain, setChain] = useState<ChainLink[] | null>(null);
  const [loadedName, setLoadedName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const person = { ...given, name: given.name ?? loadedName ?? 'This person' };

  useEffect(() => {
    const controller = new AbortController();
    setChain(null);
    setError(null);
    hierarchyAdminApi
      .chain(given.userId, controller.signal)
      .then((result) => {
        setLoadedName(result.person.name);
        setChain(result.chain);
      })
      .catch((caught: unknown) => {
        if (isAbort(caught)) return;
        const message = readFailure(caught, onUnauthorized, 'Could not load the reporting line.');
        if (message !== null) setError(message);
      });
    return () => controller.abort();
  }, [given.userId, onUnauthorized]);

  return (
    <section className="tc-card hrw-chain" aria-labelledby={`${uid}-title`}>
      <div className="hrw-chain__head">
        <h3 className="tc-dialog__section-title" id={`${uid}-title`}>
          {person.name}’s reporting line
        </h3>
        <button type="button" className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close the reporting line">
          <Icon name="close" size={14} />
        </button>
      </div>

      {error ? (
        <FormAlert variant="error">{error}</FormAlert>
      ) : chain === null ? (
        <Loader inline size="sm" label="Loading the reporting line…" />
      ) : chain.length === 0 ? (
        <p className="tc-dialog__note">{person.name} reports to nobody: they are at the top of the company.</p>
      ) : (
        <ol className="hrw-chain__list">
          <li className="hrw-chain__item hrw-chain__item--self">
            <span className="hrw-chain__level">Employee</span>
            <span className="hrw-chain__name">{person.name}</span>
            {person.employeeCode ? <span className="tc-mono tc-muted">{person.employeeCode}</span> : null}
          </li>
          {chain.map((link, index) => (
            <li key={link.userId} className="hrw-chain__item">
              <span className="hrw-chain__level">{managerLevelLabel(index + 1)}</span>
              <span className="hrw-chain__name">{link.name}</span>
              <span className="tc-mono tc-muted">{link.employeeCode}</span>
              {link.usable ? null : <Tag tone="warn">Cannot approve now</Tag>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
