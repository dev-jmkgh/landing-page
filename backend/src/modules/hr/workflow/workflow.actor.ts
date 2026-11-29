import type { Request } from 'express';
import { requestPermissions } from '../../accounts/rbac.service';
import { hrProfileOfAccount } from '../hierarchy/hierarchy.service';
import type { EngineActor } from './workflow.engine';

/**
 * The workflow engine's view of whoever is acting, from either side of the product:
 *
 *   the HR app or HR self-service (`request.hrActor`): their HR profile decides, written as
 *     reviewer type 'manager' (an hr_users id) — how a team manager's decision always read;
 *   the HR office pages (`request.actor`): a telecalling profile decides as 'admin' (the
 *     admin portal's id space); someone with only an HR profile decides as 'manager'.
 *
 * Either way the account, its HR permissions and its own HR profile come along: the
 * permissions find their pools and the override, the profile keeps them off their own
 * requests.
 */

export async function engineActorFromHr(request: Request): Promise<EngineActor> {
  const actor = request.hrActor!;
  return {
    accountId: actor.accountId ?? request.accountId ?? null,
    name: actor.name,
    email: actor.email,
    hrUserId: actor.id,
    reviewer: { type: 'manager', id: actor.id, name: actor.name },
    permissions: actor.permissions ?? (await requestPermissions(request, 'hrm')),
    via: actor.via ?? 'bearer',
    profileId: actor.id,
  };
}

export async function engineActorFromOffice(request: Request): Promise<EngineActor> {
  const actor = request.actor!;
  const accountId = actor.accountId ?? request.accountId ?? null;
  const hrProfile = actor.profile === 'hr' ? { id: actor.id } : accountId !== null ? await hrProfileOfAccount(accountId) : null;
  return {
    accountId,
    name: actor.name,
    email: actor.email,
    hrUserId: hrProfile?.id ?? null,
    reviewer: actor.profile === 'hr' ? { type: 'manager', id: actor.id, name: actor.name } : { type: 'admin', id: actor.id, name: actor.name },
    permissions: await requestPermissions(request, 'hrm'),
    via: actor.via,
    profileId: actor.id,
  };
}

/** Whichever of the two the request carries. */
export async function engineActorFor(request: Request): Promise<EngineActor> {
  return request.hrActor ? engineActorFromHr(request) : engineActorFromOffice(request);
}
