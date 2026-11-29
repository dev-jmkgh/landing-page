'use client';

import { useState } from 'react';
import { OrgChartTab } from './hierarchy/OrgChartTab';
import { StandInsTab } from './hierarchy/StandInsTab';
import { readUrlEnum, useUrlParam } from './leave/shared';

/**
 * Reporting lines, for HR: who reports to whom, level by level, each person's line upwards,
 * and the stand-ins acting on approvers' approvals while they are away. Department heads
 * are set under Organisation; who reports to whom on the employee record.
 *
 * Reading needs `hrm.hierarchy.view`; naming and ending stand-ins `hrm.hierarchy.manage`.
 * The tab is kept in the address (`?rlTab=`).
 */

const TABS = [
  { key: 'tree', label: 'Org chart' },
  { key: 'standins', label: 'Stand-ins' },
] as const;

type Tab = (typeof TABS)[number]['key'];
const TAB_KEYS = TABS.map((tab) => tab.key);

export function HrReportingPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [tab, setTab] = useState<Tab>(() => readUrlEnum('rlTab', TAB_KEYS, 'tree'));
  useUrlParam('rlTab', tab === 'tree' ? null : tab);

  return (
    <>
      <div className="hrl-subnav">
        <div className="admin-tabs" role="tablist" aria-label="Reporting lines">
          {TABS.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              id={`hrw-rl-tab-${item.key}`}
              aria-controls="hrw-rl-tabpanel"
              className="admin-tab"
              aria-selected={tab === item.key}
              onClick={() => setTab(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div id="hrw-rl-tabpanel" role="tabpanel" aria-labelledby={`hrw-rl-tab-${tab}`}>
        {tab === 'tree' ? <OrgChartTab onUnauthorized={onUnauthorized} /> : null}
        {tab === 'standins' ? <StandInsTab onUnauthorized={onUnauthorized} /> : null}
      </div>
    </>
  );
}
