import { parseTimestampMs } from './shared.js';
import type { ActiveStageDelegation, DelegationRule, StageApproval } from './types.js';

export function isActiveAt(startAt: string, endAt: string, atMs: number): boolean {
  const startMs = parseTimestampMs(startAt);
  const endMs = parseTimestampMs(endAt);
  return startMs !== null && endMs !== null && atMs >= startMs && atMs <= endMs;
}

/**
 * Finds which of the stage's own approvers `actorId` can speak for: themselves, plus anyone who
 * delegated to them. A delegate can delegate again, so each link is checked at the time it was
 * made, which is when the engine authorized it.
 */
export function findRepresentedApprovers(
  actorId: string,
  baseApprovers: readonly string[],
  delegations: readonly DelegationRule[],
  stageDelegations: readonly ActiveStageDelegation[],
  atMs: number,
  visited: ReadonlySet<string> = new Set()
): string[] {
  if (visited.has(actorId)) return [];
  const represented = new Set<string>();
  if (baseApprovers.includes(actorId)) represented.add(actorId);

  for (const rule of delegations) {
    if (
      rule.toActorId === actorId &&
      baseApprovers.includes(rule.fromActorId) &&
      isActiveAt(rule.startAt, rule.endAt, atMs)
    ) {
      represented.add(rule.fromActorId);
    }
  }
  for (const link of stageDelegations) {
    if (link.toActorId !== actorId || !isActiveAt(link.createdAt, link.expiresAt, atMs)) continue;
    const createdMs = parseTimestampMs(link.createdAt) ?? atMs;
    const upstream = findRepresentedApprovers(
      link.fromActorId,
      baseApprovers,
      delegations,
      stageDelegations,
      createdMs,
      new Set([...visited, actorId])
    );
    for (const approverId of upstream) represented.add(approverId);
  }
  return [...represented];
}

/**
 * Counts approvals so that each one uses up a different approver's place. Someone covering for
 * two approvers can fill either place, so this looks for the assignment that counts the most
 * (bipartite matching) rather than depending on who approved first.
 */
export function countDistinctApprovals(approvals: readonly StageApproval[]): number {
  const filledBy = new Map<string, StageApproval>();

  const place = (approval: StageApproval, tried: Set<string>): boolean => {
    for (const approverId of approval.onBehalfOf) {
      if (tried.has(approverId)) continue;
      tried.add(approverId);
      const occupant = filledBy.get(approverId);
      if (!occupant || place(occupant, tried)) {
        filledBy.set(approverId, approval);
        return true;
      }
    }
    return false;
  };

  return approvals.filter((approval) => place(approval, new Set())).length;
}
