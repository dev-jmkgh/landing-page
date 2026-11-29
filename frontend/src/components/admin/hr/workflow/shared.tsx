'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError } from '@/lib/api';
import { peopleApi, type Department } from '@/lib/hr';
import { leaveAdminApi, type HrEmployeeOption, type LeaveType } from '@/lib/hrLeave';
import {
  hierarchyAdminApi,
  poolLabel,
  workflowAdminApi,
  type AccountChoice,
  type ApprovalGroup,
  type NameLookup,
  type NamedPerson,
  type WorkflowDefinition,
  type WorkflowOptions,
} from '@/lib/hrWorkflow';
import type { EmployeeSearch } from '../leave/EmployeePicker';
import { useHrCan } from '../onbehalf/shared';
import { isAbort } from '../people/shared';

/**
 * Pieces the workflow screens share: the account picker's source, and the reference lists
 * that turn ids in a workflow into names (groups, pools, departments, leave types, people).
 */

/** An account as the shared employee picker shows it. HR staff with no HR profile have no code. */
export function accountOption(choice: AccountChoice): HrEmployeeOption {
  return {
    id: choice.accountId,
    name: choice.name,
    employeeCode: choice.employeeCode ?? '',
    email: choice.email,
    isActive: true,
    departmentName: null,
    designationName: null,
  };
}

/**
 * The picker's source for approvers, group members and stand-ins: switched-on ACCOUNTS
 * (`/hierarchy/people`), one page at a time. The option's `id` is the account id.
 */
export const accountSearch: EmployeeSearch = (query, signal) =>
  hierarchyAdminApi
    .people({ q: query.q, page: query.page, pageSize: query.pageSize }, signal)
    .then((page) => ({ ...page, items: page.items.map(accountOption) }));

/** The most groups one page brings for the group select — the server's page limit. */
export const GROUP_SELECT_PAGE_SIZE = 100;

export type WorkflowRefs = {
  options: WorkflowOptions;
  /** The first page of approval groups, for the select and for names. */
  groups: ApprovalGroup[];
  groupsTotal: number;
  /** Null when this account cannot read them; ids are then shown as numbers. */
  departments: Department[] | null;
  leaveTypes: LeaveType[] | null;
};

/**
 * Loads what the workflow list and editor need beside the workflows themselves. Departments
 * and leave types are optional: without the permission to read them, a condition still
 * works, with a number in place of a name.
 */
export function useWorkflowRefs(onUnauthorized: () => void) {
  const can = useHrCan();
  const canDepartments = can('hrm.organisation.view');
  const canLeaveTypes = can('hrm.leave.view');
  const [refs, setRefs] = useState<WorkflowRefs | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [names, setNames] = useState<Map<number, NamedPerson>>(() => new Map());
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError(null);
    Promise.all([
      workflowAdminApi.options(signal),
      workflowAdminApi.groups({ page: 1, pageSize: GROUP_SELECT_PAGE_SIZE }, signal),
      canDepartments ? peopleApi.listDepartments(signal).catch(() => null) : Promise.resolve(null),
      canLeaveTypes ? leaveAdminApi.listTypes(signal).catch(() => null) : Promise.resolve(null),
    ])
      .then(([options, groups, departments, leaveTypes]) => {
        setRefs({ options, groups: groups.items, groupsTotal: groups.total, departments, leaveTypes });
      })
      .catch((caught: unknown) => {
        if (isAbort(caught)) return;
        if (caught instanceof ApiError && caught.status === 401) {
          onUnauthorized();
          return;
        }
        setError(caught instanceof ApiError ? caught.message : 'Could not load what the workflows refer to.');
      });
    return () => controller.abort();
  }, [canDepartments, canLeaveTypes, onUnauthorized, version]);

  const reload = useCallback(() => setVersion((value) => value + 1), []);

  /**
   * Remembers people by account: those the loaded workflows name (with whether their account
   * is switched on), and anyone picked in an editor — so a chip keeps its name however the
   * spec it sits in is rebuilt.
   */
  const rememberPeople = useCallback((people: NamedPerson[]) => {
    if (people.length === 0) return;
    setNames((current) => {
      const next = new Map(current);
      for (const person of people) next.set(person.accountId, person);
      return next;
    });
  }, []);

  /** A person picked in an editor: the picker lists switched-on accounts only. */
  const rememberName = useCallback(
    (accountId: number, name: string) => rememberPeople([{ accountId, name, active: true }]),
    [rememberPeople],
  );

  const lookup = useMemo(() => nameLookup(refs, names), [refs, names]);

  return { refs, error, reload, rememberName, rememberPeople, lookup };
}

/** Every named person the workflows' stages carry, approvers, escalation and fallback alike. */
export function peopleNamedIn(definitions: WorkflowDefinition[]): NamedPerson[] {
  return definitions.flatMap((definition) =>
    definition.stages.flatMap((stage) =>
      [...stage.approvers, ...stage.escalateTo, ...stage.fallback].flatMap((spec) =>
        spec.kind === 'specific' ? (spec.people ?? []) : [],
      ),
    ),
  );
}

/** Ids to names; null for a person this screen has no name for. */
export function nameLookup(refs: WorkflowRefs | null, names: Map<number, NamedPerson>): NameLookup {
  return {
    person: (id) => names.get(id) ?? null,
    group: (id) => refs?.groups.find((group) => group.id === id)?.name ?? `Group #${id}`,
    pool: (code) => {
      const label = refs?.options.pools.find((pool) => pool.code === code)?.label;
      return label ? poolLabel(label) : `Anyone holding ${code}`;
    },
    department: (id) => refs?.departments?.find((department) => department.id === id)?.name ?? `Department #${id}`,
    leaveType: (id) => refs?.leaveTypes?.find((type) => type.id === id)?.name ?? `Leave type #${id}`,
  };
}

/** A key for a list item that has no id of its own (a stage, a condition) while it is edited. */
let draftKey = 0;
export function newDraftKey(): string {
  draftKey += 1;
  return `draft-${draftKey}`;
}
