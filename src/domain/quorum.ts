import { parseTimestampMs } from './shared.js';
import type { ActiveStageDelegation, DelegationRule, StageVote } from './types.js';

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

type Seat = Pick<StageVote, 'onBehalfOf'>;

/**
 * Counts votes so that each one uses up a different approver's place. Someone covering for
 * two approvers can fill either place, so this looks for the assignment that counts the most
 * (bipartite matching) rather than depending on who voted first.
 */
export function countDistinctVotes(votes: readonly Seat[]): number {
  const filledBy = new Map<string, Seat>();

  const place = (vote: Seat, tried: Set<string>): boolean => {
    for (const approverId of vote.onBehalfOf) {
      if (tried.has(approverId)) continue;
      tried.add(approverId);
      const occupant = filledBy.get(approverId);
      if (!occupant || place(occupant, tried)) {
        filledBy.set(approverId, vote);
        return true;
      }
    }
    return false;
  };

  return votes.filter((vote) => place(vote, new Set())).length;
}

export interface Tally {
  /** REPEAT: the vote adds nothing, because this person or everyone they act for has voted. */
  outcome: 'APPROVED' | 'REJECTED' | 'PENDING' | 'REPEAT';
  approvals: number;
  required: number;
}

/** Works out where a stage stands once `vote` joins the `earlier` votes on it. */
export function tallyVote(
  vote: StageVote,
  earlier: readonly StageVote[],
  eligible: readonly string[],
  requiredApprovals: number | 'ALL'
): Tally {
  const isRepeat =
    earlier.some((v) => v.actorId === vote.actorId) ||
    countDistinctVotes([...earlier, vote]) === countDistinctVotes(earlier);
  const cast = isRepeat ? earlier : [...earlier, vote];

  const needsAll = requiredApprovals === 'ALL';
  const required = needsAll ? eligible.length : requiredApprovals;
  // ALL follows current membership, so votes for people who have left don't count.
  const counted = needsAll
    ? cast.map((v) => ({ ...v, onBehalfOf: v.onBehalfOf.filter((id) => eligible.includes(id)) }))
    : cast;
  const rejects = counted.filter((v) => v.decision === 'REJECT');
  const rejections = countDistinctVotes(rejects);
  const ordered = [...rejects, ...counted.filter((v) => v.decision === 'APPROVE')];
  const approvals = countDistinctVotes(ordered) - rejections;
  // The most approvals the stage could still end up with if everyone left approves.
  const reachable =
    countDistinctVotes([...ordered, ...eligible.map((id) => ({ onBehalfOf: [id] }))]) - rejections;

  const outcome = (): Tally['outcome'] => {
    // A repeat still helps once enough others have left for the stage to be complete.
    if (vote.decision === 'APPROVE' && approvals >= required) return 'APPROVED';
    if (isRepeat) return 'REPEAT';
    return vote.decision === 'REJECT' && reachable < required ? 'REJECTED' : 'PENDING';
  };
  return { outcome: outcome(), approvals, required };
}
