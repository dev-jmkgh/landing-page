'use client';

import { useCallback, useState } from 'react';
import { readUrlEnum, useUrlParam } from './leave/shared';
import { ApprovalGroupsTab } from './workflow/ApprovalGroupsTab';
import { RequestTypesTab } from './workflow/RequestTypesTab';
import { WorkflowsTab } from './workflow/WorkflowsTab';

/**
 * Approval workflows, for HR: who approves leave, work from home, field work, attendance
 * corrections, permission and HR's own request types — and in what order — the request types
 * themselves (their forms, and whether they are approved first), and the approval groups a
 * stage can ask. Three tabs, each mounted only while visible; the tab is kept in the address
 * (`?wfTab=`), so a refresh or Back reopens it.
 *
 * Reading needs `hrm.workflows.view`; every change `hrm.workflows.manage`, and the
 * controls for changes are shown only to an account that holds it.
 */

const TABS = [
  { key: 'workflows', label: 'Workflows' },
  { key: 'types', label: 'Request types' },
  { key: 'groups', label: 'Approval groups' },
] as const;

type Tab = (typeof TABS)[number]['key'];
const TAB_KEYS = TABS.map((tab) => tab.key);

export function HrWorkflowsPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [tab, setTab] = useState<Tab>(() => readUrlEnum('wfTab', TAB_KEYS, 'workflows'));
  useUrlParam('wfTab', tab === 'workflows' ? null : tab);

  const showWorkflows = useCallback(() => {
    setTab('workflows');
    window.scrollTo({ top: 0 });
  }, []);

  return (
    <>
      <div className="hrl-subnav">
        <div className="admin-tabs" role="tablist" aria-label="Approval workflows">
          {TABS.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              id={`hrw-tab-${item.key}`}
              aria-controls="hrw-tabpanel"
              className="admin-tab"
              aria-selected={tab === item.key}
              onClick={() => setTab(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div id="hrw-tabpanel" role="tabpanel" aria-labelledby={`hrw-tab-${tab}`}>
        {tab === 'workflows' ? <WorkflowsTab onUnauthorized={onUnauthorized} /> : null}
        {tab === 'types' ? <RequestTypesTab onUnauthorized={onUnauthorized} onShowWorkflows={showWorkflows} /> : null}
        {tab === 'groups' ? <ApprovalGroupsTab onUnauthorized={onUnauthorized} /> : null}
      </div>
    </>
  );
}
