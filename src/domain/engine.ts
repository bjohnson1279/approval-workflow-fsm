import { createWorkTimeCounter, findCalendarError } from './calendar.js';
import { computeSnapshotId } from './canonical.js';
import { findRepresentedApprovers, tallyVote, type Tally } from './quorum.js';
import { findDataError, findRuleError, stageApplies } from './rules.js';
import { parseTimestampMs, resolveRoleMembers } from './shared.js';
import {
  DEFAULT_TERMINAL_STATES,
  type ActiveStageDelegation,
  type ApproveEvent,
  type AuditEntry,
  type ChangeSettings,
  type DelegationRule,
  type EvaluateWorkflowInput,
  type EvaluateWorkflowResult,
  type OutboxEffect,
  type RejectEvent,
  type RejectedEvent,
  type RejectionCode,
  type RemindApproverEffect,
  type ReminderSettings,
  type RemindSubmitterEffect,
  type RequestData,
  type RoleAssignments,
  type ResubmitEvent,
  type StageDefinition,
  type StageVote,
  type SubmitEvent,
  type TerminalStatus,
  type TransitionEntry,
  type VotingSettings,
  type WorkflowDefinition,
  type WorkflowEvent,
  type WorkflowState,
  type WorkflowStatus
} from './types.js';

const MS_PER_HOUR = 3_600_000;

function isTerminalStatus(
  status: WorkflowStatus,
  terminalStates: readonly TerminalStatus[]
): status is TerminalStatus {
  return (terminalStates as readonly string[]).includes(status);
}

function cloneInitialState(initialState?: WorkflowState): WorkflowState {
  if (!initialState) {
    return {
      snapshotId: '',
      status: 'DRAFT',
      submitterId: null,
      requestData: {},
      skippedStageIds: [],
      currentStageId: null,
      stageEnteredAt: null,
      assignedApproverIds: [],
      stageVotes: [],
      activeDelegations: [],
      processedEventKeys: [],
      history: [],
      lastEventAt: null,
      outboxEffects: []
    };
  }

  return {
    snapshotId: initialState.snapshotId,
    status: initialState.status,
    submitterId: initialState.submitterId,
    requestData: { ...initialState.requestData },
    skippedStageIds: [...(initialState.skippedStageIds ?? [])],
    currentStageId: initialState.currentStageId,
    stageEnteredAt: initialState.stageEnteredAt,
    assignedApproverIds: [...initialState.assignedApproverIds],
    stageVotes: (initialState.stageVotes ?? []).map((v) => ({
      ...v,
      onBehalfOf: [...v.onBehalfOf]
    })),
    activeDelegations: initialState.activeDelegations.map((d) => ({ ...d })),
    processedEventKeys: [...initialState.processedEventKeys],
    history: initialState.history.map((h) => ({ ...h })),
    lastReminderAt: initialState.lastReminderAt ?? null,
    lastEventAt: initialState.lastEventAt ?? initialState.history.at(-1)?.timestamp ?? null,
    // Earlier effects were already handed to the caller; repeating them would notify twice.
    outboxEffects: []
  };
}

function getEventTimestamp(event: WorkflowEvent): string {
  return event.type === 'TICK_SLA' ? event.asOfTimestamp : event.timestamp;
}

function getEventActorId(event: WorkflowEvent): string | null {
  switch (event.type) {
    case 'SUBMIT':
    case 'APPROVE':
    case 'REJECT':
    case 'REQUEST_CHANGES':
    case 'RESUBMIT':
    case 'CANCEL':
      return event.actorId;
    case 'DELEGATE':
      return event.fromActorId;
    case 'TICK_SLA':
      return null;
  }
}

/** Explicit `approverIds` win; otherwise the stage belongs to the members of `approverRole`. */
function resolveBaseApprovers(
  stage: StageDefinition,
  roleAssignments: RoleAssignments
): readonly string[] {
  return stage.approverIds && stage.approverIds.length > 0
    ? stage.approverIds
    : resolveRoleMembers(stage.approverRole, roleAssignments);
}

/** A stage's own settings win over the definition's, which win over the built-in defaults. */
function resolveVoting(
  definition: WorkflowDefinition,
  stage: StageDefinition
): Required<VotingSettings> {
  const defaults = definition.votingDefaults;
  return {
    rejection: stage.voting?.rejection ?? defaults?.rejection ?? 'FINAL',
    submitterInAll:
      stage.voting?.submitterInAll ??
      defaults?.submitterInAll ??
      (stage.allowSelfApproval ? 'INCLUDED' : 'EXCLUDED'),
    onEscalation: stage.voting?.onEscalation ?? defaults?.onEscalation ?? 'DROP_VOTES'
  };
}

/** Checked on every SLA check too, because a definition can change while requests are running. */
function findClockError(definition: WorkflowDefinition): string | null {
  const calendarError = findCalendarError(definition.calendar);
  if (calendarError !== null) return calendarError;
  const stage = definition.calendar
    ? undefined
    : definition.stages.find((s) => s.slaClock === 'WORKING');
  return stage
    ? `Stage '${stage.stageId}' counts working hours, but the definition has no calendar.`
    : null;
}

function resolveChanges(
  definition: WorkflowDefinition,
  stage: StageDefinition | undefined
): Required<ChangeSettings> {
  const defaults = definition.changeDefaults;
  return {
    allowed: stage?.changes?.allowed ?? defaults?.allowed ?? true,
    onResubmit: stage?.changes?.onResubmit ?? defaults?.onResubmit ?? 'RESTART'
  };
}

function resolveReminders(
  definition: WorkflowDefinition,
  stage: StageDefinition
): Required<ReminderSettings> {
  return {
    hoursBeforeDeadline: [],
    changesEveryHours: 0,
    ...definition.reminderDefaults,
    ...stage.reminders
  };
}

/** The stage's own approvers whose votes can count, which may leave out the submitter. */
export function resolveEligibleApprovers(
  definition: WorkflowDefinition,
  stage: StageDefinition,
  roleAssignments: RoleAssignments,
  submitterId: string | null
): string[] {
  const approvers = [...new Set(resolveBaseApprovers(stage, roleAssignments))];
  const others = approvers.filter((id) => id !== submitterId);
  if (stage.requiredApprovals !== 'ALL') return stage.allowSelfApproval ? approvers : others;

  const included = resolveVoting(definition, stage).submitterInAll === 'INCLUDED';
  // Being one voice among several is not the same as approving your own request alone.
  return included && (stage.allowSelfApproval || others.length > 0) ? approvers : others;
}

/**
 * Derives the stages already satisfied. Pass `approvedStageId` when that stage is being approved now.
 * An approval made after an escalation satisfies both the stage that approved and the stage
 * the escalation started from. Stages that were jumped over, or that only stood in and then
 * timed out themselves, still need their own approval.
 */
function resolveCompletedStages(
  history: readonly TransitionEntry[],
  approvedStageId?: string
): Set<string> {
  const completed = new Set<string>();
  let escalationOrigin: string | null = null;

  const complete = (stageId: string): void => {
    completed.add(stageId);
    if (escalationOrigin !== null) completed.add(escalationOrigin);
    escalationOrigin = null;
  };

  for (const entry of history) {
    if (entry.eventType === 'RESUBMIT') {
      escalationOrigin = null;
      if (entry.restarted) completed.clear();
    } else if (entry.escalated) {
      escalationOrigin ??= entry.fromStageId;
    } else if (
      entry.eventType === 'APPROVE' &&
      entry.fromStageId !== null &&
      // An approval that stays on its stage is one of several that the stage needs.
      entry.toStageId !== entry.fromStageId
    ) {
      complete(entry.fromStageId);
    }
  }
  if (approvedStageId !== undefined) complete(approvedStageId);

  return completed;
}

/**
 * Resolves the effective assigned approver IDs for a stage at a given timestamp.
 * When `stage.allowDelegation` is true, any base approver with an active
 * out-of-office `DelegationRule` is transparently forwarded to `rule.toActorId`.
 */
function resolveAssignedApprovers(
  stage: StageDefinition,
  delegations: readonly DelegationRule[],
  roleAssignments: RoleAssignments,
  atTimestampMs: number
): { approverIds: string[]; forwardedPairs: Array<{ fromActorId: string; toActorId: string }> } {
  const baseApprovers = resolveBaseApprovers(stage, roleAssignments);
  if (baseApprovers.length === 0) {
    return { approverIds: [], forwardedPairs: [] };
  }

  const resolved = new Set<string>();
  const forwardedPairs: Array<{ fromActorId: string; toActorId: string }> = [];

  for (const baseId of baseApprovers) {
    if (!stage.allowDelegation) {
      resolved.add(baseId);
      continue;
    }

    const activeRules = delegations.filter((rule) => {
      if (rule.fromActorId !== baseId) return false;
      const startMs = parseTimestampMs(rule.startAt);
      const endMs = parseTimestampMs(rule.endAt);
      if (startMs === null || endMs === null) return false;
      return atTimestampMs >= startMs && atTimestampMs <= endMs;
    });

    if (activeRules.length > 0) {
      for (const rule of activeRules) {
        resolved.add(rule.toActorId);
        forwardedPairs.push({ fromActorId: baseId, toActorId: rule.toActorId });
      }
    } else {
      resolved.add(baseId);
    }
  }

  return {
    approverIds: Array.from(resolved),
    forwardedPairs
  };
}

type AuthorizationResult =
  | { authorized: true }
  | { authorized: false; code: 'DELEGATION_EXPIRED' | 'UNAUTHORIZED_APPROVER'; message: string };

/**
 * Checks whether `actorId` is authorized to act on `stage` at `atTimestampMs`,
 * considering direct stage approvers, active out-of-office `DelegationRule`s,
 * and active explicit `DELEGATE` events.
 */
function checkApproverAuthorization(
  actorId: string,
  stage: StageDefinition,
  delegations: readonly DelegationRule[],
  roleAssignments: RoleAssignments,
  activeStageDelegations: readonly ActiveStageDelegation[],
  atTimestampMs: number
): AuthorizationResult {
  const baseApprovers = resolveBaseApprovers(stage, roleAssignments);

  // Fail closed: with no approvers and no known role members, nobody may act.
  if (baseApprovers.length === 0) {
    return {
      authorized: false,
      code: 'UNAUTHORIZED_APPROVER',
      message: `Stage '${stage.stageId}' has no approverIds and no members in roleAssignments for role '${stage.approverRole}'.`
    };
  }

  // Direct stage approver is always authorized.
  if (baseApprovers.includes(actorId)) {
    return { authorized: true };
  }

  if (stage.allowDelegation) {
    // Check out-of-office DelegationRule entries for any base approver.
    const matchingRules = delegations.filter(
      (rule) => rule.toActorId === actorId && baseApprovers.includes(rule.fromActorId)
    );

    if (matchingRules.length > 0) {
      const hasActiveRule = matchingRules.some((rule) => {
        const startMs = parseTimestampMs(rule.startAt);
        const endMs = parseTimestampMs(rule.endAt);
        if (startMs === null || endMs === null) return false;
        return atTimestampMs >= startMs && atTimestampMs <= endMs;
      });

      if (hasActiveRule) {
        return { authorized: true };
      }

      return {
        authorized: false,
        code: 'DELEGATION_EXPIRED',
        message: `Delegation rule for actor '${actorId}' on stage '${stage.stageId}' is not active at the event timestamp.`
      };
    }

    // Check explicit DELEGATE events recorded on this stage.
    const matchingStageDelegations = activeStageDelegations.filter(
      (d) => d.stageId === stage.stageId && d.toActorId === actorId
    );

    if (matchingStageDelegations.length > 0) {
      const hasActiveStageDelegation = matchingStageDelegations.some((d) => {
        const createdMs = parseTimestampMs(d.createdAt);
        const expiresMs = parseTimestampMs(d.expiresAt);
        if (createdMs === null || expiresMs === null) return false;
        return atTimestampMs >= createdMs && atTimestampMs <= expiresMs;
      });

      if (hasActiveStageDelegation) {
        return { authorized: true };
      }

      return {
        authorized: false,
        code: 'DELEGATION_EXPIRED',
        message: `Stage delegation for actor '${actorId}' on stage '${stage.stageId}' has expired.`
      };
    }
  }

  return {
    authorized: false,
    code: 'UNAUTHORIZED_APPROVER',
    message: `Actor '${actorId}' is not an authorized approver for stage '${stage.stageId}'.`
  };
}

function buildStageNotifications(
  workflowId: string,
  stage: StageDefinition,
  approverIds: readonly string[],
  reason?: string
): OutboxEffect[] {
  return approverIds.map((recipientId) => ({
    type: 'NOTIFY_APPROVER',
    recipientId,
    stageId: stage.stageId,
    workflowId,
    ...(reason !== undefined ? { reason } : {})
  }));
}

function findStage(
  definition: WorkflowDefinition,
  stageId: string | null
): StageDefinition | undefined {
  if (!stageId) return undefined;
  return definition.stages.find((s) => s.stageId === stageId);
}

/**
 * Pure, zero-I/O deterministic finite state machine evaluator for multi-step
 * HR approval workflows.
 */
export function evaluateWorkflow(input: EvaluateWorkflowInput): EvaluateWorkflowResult {
  const { definition, initialState, events, delegations = [], roleAssignments = {}, asOfTimestamp } = input;
  const terminalStates = definition.terminalStates ?? DEFAULT_TERMINAL_STATES;

  const state = cloneInitialState(initialState);
  const rejectedEvents: RejectedEvent[] = [];
  const auditTrail: AuditEntry[] = [];
  let sequence = 0;

  const isBeforeLastEvent = (timestampMs: number): boolean => {
    const lastMs = state.lastEventAt ? parseTimestampMs(state.lastEventAt) : null;
    return lastMs !== null && timestampMs < lastMs;
  };

  const recordRejection = (
    event: WorkflowEvent,
    code: RejectionCode,
    message: string
  ): void => {
    rejectedEvents.push({ event, code, message });
    auditTrail.push({
      sequence: ++sequence,
      eventType: event.type,
      timestamp: getEventTimestamp(event),
      actorId: getEventActorId(event),
      outcome: 'REJECTED',
      fromStatus: state.status,
      toStatus: state.status,
      fromStageId: state.currentStageId,
      toStageId: state.currentStageId,
      details: `${code}: ${message}`
    });
  };

  /** Whether this is the submitter, on a stage that doesn't let them decide their own request. */
  const isBarredSubmitter = (actorId: string, stage: StageDefinition): boolean =>
    state.submitterId !== null &&
    actorId === state.submitterId &&
    !stage.allowSelfApproval &&
    // Only `submitterInAll: INCLUDED` makes a barred submitter eligible.
    !resolveEligibleApprovers(definition, stage, roleAssignments, state.submitterId).includes(
      actorId
    );

  const findNextStage = (
    completed: ReadonlySet<string>,
    skippedStageIds: readonly string[]
  ): StageDefinition | undefined =>
    definition.stages.find(
      (s) => !completed.has(s.stageId) && !skippedStageIds.includes(s.stageId)
    );

  /**
   * Checks the definition and data behind a SUBMIT or RESUBMIT. Returns the stages that the
   * request doesn't need, or null after recording why it was refused.
   */
  const checkSubmission = (
    event: SubmitEvent | ResubmitEvent,
    data: RequestData
  ): string[] | null => {
    if (definition.stages.length === 0) {
      recordRejection(
        event,
        'INVALID_WORKFLOW_DEFINITION',
        'Workflow definition must declare at least one stage.'
      );
      return null;
    }

    if (new Set(definition.stages.map((s) => s.stageId)).size !== definition.stages.length) {
      recordRejection(
        event,
        'INVALID_WORKFLOW_DEFINITION',
        'Workflow definition must not repeat a stageId.'
      );
      return null;
    }

    const ruleError = findClockError(definition) ?? findRuleError(definition);
    if (ruleError !== null) {
      recordRejection(event, 'INVALID_WORKFLOW_DEFINITION', ruleError);
      return null;
    }
    const dataError = findDataError(definition, data);
    if (dataError !== null) {
      recordRejection(event, 'INVALID_REQUEST_DATA', dataError);
      return null;
    }

    const skippedStageIds = definition.stages
      .filter((s) => !stageApplies(s.when, data))
      .map((s) => s.stageId);
    if (!findNextStage(new Set(), skippedStageIds)) {
      // Approving with nobody asked is more likely a gap in the rules than the intent.
      recordRejection(
        event,
        'NO_APPLICABLE_STAGE',
        'No stage applies to this request, so nobody would approve it.'
      );
      return null;
    }

    const unreachable = definition.stages.find((s) => {
      if (s.requiredApprovals === undefined || s.requiredApprovals === 1) return false;
      // Role membership can change later, but a fixed list that is too short never works.
      if (!s.approverIds || s.approverIds.length === 0) return false;
      const minimum = s.requiredApprovals === 'ALL' ? 1 : s.requiredApprovals;
      return (
        resolveEligibleApprovers(definition, s, roleAssignments, event.actorId).length < minimum
      );
    });
    if (unreachable) {
      recordRejection(
        event,
        'INVALID_WORKFLOW_DEFINITION',
        `Stage '${unreachable.stageId}' lists too few approvers who can approve a request from '${event.actorId}'.`
      );
      return null;
    }

    return skippedStageIds;
  };

  const withoutVoters = (stageId: string, approverIds: string[]): string[] => {
    const voters = new Set(
      (state.stageVotes ?? []).filter((v) => v.stageId === stageId).map((v) => v.actorId)
    );
    const waiting = approverIds.filter((id) => !voters.has(id));
    return waiting.length > 0 ? waiting : approverIds;
  };

  /**
   * Counts an authorized decision on a stage. Returns true when it settles the stage. Otherwise
   * records it, either as a vote that leaves the stage waiting or as a rejected event.
   */
  const castVote = (
    event: ApproveEvent | RejectEvent,
    stage: StageDefinition,
    timestampMs: number
  ): boolean => {
    const { rejection } = resolveVoting(definition, stage);
    const requiredApprovals = stage.requiredApprovals ?? 1;
    if (rejection === 'FINAL' && (event.type === 'REJECT' || requiredApprovals === 1)) return true;

    const eligible = resolveEligibleApprovers(
      definition,
      stage,
      roleAssignments,
      state.submitterId
    );
    const vote: StageVote = {
      stageId: stage.stageId,
      decision: event.type,
      actorId: event.actorId,
      onBehalfOf: findRepresentedApprovers(
        event.actorId,
        eligible,
        delegations,
        state.activeDelegations.filter((d) => d.stageId === stage.stageId),
        timestampMs
      ),
      timestamp: event.timestamp
    };
    if (vote.onBehalfOf.length === 0) {
      recordRejection(
        event,
        'UNAUTHORIZED_APPROVER',
        `'${event.actorId}' does not act for anyone whose vote counts on stage '${stage.stageId}'.`
      );
      return false;
    }

    const allVotes = state.stageVotes ?? [];
    const { outcome, approvals, required }: Tally = tallyVote(
      vote,
      allVotes.filter((v) => v.stageId === stage.stageId),
      eligible,
      requiredApprovals
    );
    if (outcome === 'APPROVED' || outcome === 'REJECTED') return true;
    if (outcome === 'REPEAT') {
      recordRejection(
        event,
        'ALREADY_DECIDED',
        `'${event.actorId}' cannot vote again on stage '${stage.stageId}': they, or everyone they act for, have already been counted.`
      );
      return false;
    }

    const reason = event.type === 'APPROVE' ? event.comment : event.reason;
    state.processedEventKeys.push(event.idempotencyKey);
    state.stageVotes = [...allVotes, vote];
    state.assignedApproverIds = state.assignedApproverIds.filter((id) => id !== event.actorId);
    state.history.push({
      fromStatus: state.status,
      toStatus: state.status,
      fromStageId: stage.stageId,
      toStageId: stage.stageId,
      eventType: event.type,
      actorId: event.actorId,
      timestamp: event.timestamp,
      ...(reason !== undefined ? { reason } : {}),
      escalated: false
    });
    const verb = event.type === 'APPROVE' ? 'approved' : 'voted against';
    auditTrail.push({
      sequence: ++sequence,
      eventType: event.type,
      timestamp: event.timestamp,
      actorId: event.actorId,
      outcome: 'APPLIED',
      fromStatus: state.status,
      toStatus: state.status,
      fromStageId: stage.stageId,
      toStageId: stage.stageId,
      details: `Stage '${stage.stageId}' ${verb} by '${event.actorId}' (${approvals} of ${required} approvals).`
    });
    return false;
  };

  /** Reminders that fell due after `remindedAt`, in hours since the wait began, up to `elapsed`. */
  const buildReminders = (
    stage: StageDefinition,
    sentBack: TransitionEntry | undefined,
    remindedAt: number,
    elapsed: number
  ): Array<RemindApproverEffect | RemindSubmitterEffect> => {
    const { hoursBeforeDeadline, changesEveryHours } = resolveReminders(definition, stage);
    const base = { stageId: stage.stageId, workflowId: definition.workflowId };

    if (sentBack) {
      const isDue =
        changesEveryHours > 0 &&
        Math.floor(elapsed / changesEveryHours) > Math.floor(remindedAt / changesEveryHours);
      if (!isDue || state.submitterId === null) return [];
      return [
        {
          type: 'REMIND_SUBMITTER',
          recipientId: state.submitterId,
          ...base,
          hoursWaiting: elapsed,
          ...(sentBack.reason !== undefined ? { reason: sentBack.reason } : {})
        }
      ];
    }

    const isDue = hoursBeforeDeadline.some((hours) => {
      const remindAt = stage.slaHours - hours;
      return remindAt > remindedAt && remindAt <= elapsed;
    });
    if (!isDue) return [];
    return state.assignedApproverIds.map((recipientId) => ({
      type: 'REMIND_APPROVER',
      recipientId,
      ...base,
      hoursLeft: stage.slaHours - elapsed
    }));
  };

  let countWorkTime: ReturnType<typeof createWorkTimeCounter> | undefined;

  const applySlaTick = (event: { type: 'TICK_SLA'; asOfTimestamp: string }): void => {
    const fromStatus = state.status;
    const fromStageId = state.currentStageId;

    if (isTerminalStatus(state.status, terminalStates)) {
      recordRejection(
        event,
        'TERMINAL_STATE_IMMUTABLE',
        `Workflow is in terminal state '${state.status}' and cannot process TICK_SLA.`
      );
      return;
    }

    // While the submitter has the request there is no deadline, but reminders still run.
    const sentBack =
      state.status === 'CHANGES_REQUESTED'
        ? state.history.findLast((h) => h.eventType === 'REQUEST_CHANGES')
        : undefined;
    const waitingStageId = sentBack ? sentBack.fromStageId : state.currentStageId;
    const waitingSince = sentBack ? sentBack.timestamp : state.stageEnteredAt;
    if (!waitingStageId || !waitingSince) {
      auditTrail.push({
        sequence: ++sequence,
        eventType: 'TICK_SLA',
        timestamp: event.asOfTimestamp,
        actorId: null,
        outcome: 'NOOP',
        fromStatus,
        toStatus: state.status,
        fromStageId,
        toStageId: state.currentStageId,
        details: 'Nobody has been asked to act; SLA check skipped.'
      });
      return;
    }

    const clockError = findClockError(definition);
    if (clockError !== null) {
      recordRejection(event, 'INVALID_WORKFLOW_DEFINITION', clockError);
      return;
    }

    const asOfMs = parseTimestampMs(event.asOfTimestamp);
    const enteredMs = parseTimestampMs(waitingSince);
    if (asOfMs === null || enteredMs === null) {
      recordRejection(
        event,
        'INVALID_TIMESTAMP',
        'Invalid ISO-8601 timestamp provided for SLA evaluation.'
      );
      return;
    }

    if (isBeforeLastEvent(asOfMs)) {
      auditTrail.push({
        sequence: ++sequence,
        eventType: 'TICK_SLA',
        timestamp: event.asOfTimestamp,
        actorId: null,
        outcome: 'NOOP',
        fromStatus,
        toStatus: state.status,
        fromStageId,
        toStageId: state.currentStageId,
        details: `SLA check is older than the latest event (${state.lastEventAt}); skipped.`
      });
      return;
    }
    state.lastEventAt = event.asOfTimestamp;

    const currentStage = findStage(definition, waitingStageId);
    if (!currentStage) {
      recordRejection(
        event,
        'INVALID_WORKFLOW_DEFINITION',
        `Current stage '${waitingStageId}' was not found in workflow definition.`
      );
      return;
    }

    const { calendar } = definition;
    const countsWorkingHours = calendar !== undefined && currentStage.slaClock !== 'ELAPSED';
    if (countsWorkingHours) countWorkTime ??= createWorkTimeCounter(calendar);
    const hoursUntil = (ms: number): number =>
      (countsWorkingHours && countWorkTime ? countWorkTime(enteredMs, ms) : ms - enteredMs) /
      MS_PER_HOUR;
    const elapsedHours = hoursUntil(asOfMs);
    const clockNote = countsWorkingHours ? ' of working time' : '';
    if (sentBack || elapsedHours < currentStage.slaHours) {
      const lastReminderMs = state.lastReminderAt ? parseTimestampMs(state.lastReminderAt) : null;
      // A reminder from before this wait began doesn't count.
      const remindedAt = lastReminderMs === null ? 0 : Math.max(0, hoursUntil(lastReminderMs));
      const reminders = buildReminders(currentStage, sentBack, remindedAt, elapsedHours);
      if (reminders.length > 0) {
        state.lastReminderAt = event.asOfTimestamp;
        state.outboxEffects.push(...reminders);
      }
      auditTrail.push({
        sequence: ++sequence,
        eventType: 'TICK_SLA',
        timestamp: event.asOfTimestamp,
        actorId: null,
        outcome: reminders.length > 0 ? 'APPLIED' : 'NOOP',
        fromStatus,
        toStatus: state.status,
        fromStageId,
        toStageId: state.currentStageId,
        details:
          (sentBack
            ? `Waiting for changes for ${elapsedHours.toFixed(2)}h${clockNote}.`
            : `SLA not breached (${elapsedHours.toFixed(2)}h${clockNote} < ${currentStage.slaHours}h).`) +
          (reminders.length > 0
            ? ` Reminded ${reminders.map((r) => `'${r.recipientId}'`).join(', ')}.`
            : '')
      });
      return;
    }

    if (!currentStage.escalationStageId) {
      recordRejection(
        event,
        'NO_ESCALATION_STAGE',
        `Stage '${currentStage.stageId}' exceeded SLA (${currentStage.slaHours}h) but has no escalationStageId configured.`
      );
      return;
    }

    const escalationStage = findStage(definition, currentStage.escalationStageId);
    if (!escalationStage) {
      recordRejection(
        event,
        'NO_ESCALATION_STAGE',
        `Configured escalationStageId '${currentStage.escalationStageId}' does not exist in workflow definition.`
      );
      return;
    }

    const { approverIds: resolved } = resolveAssignedApprovers(
      escalationStage,
      delegations,
      roleAssignments,
      asOfMs
    );
    const approverIds = withoutVoters(escalationStage.stageId, resolved);

    state.currentStageId = escalationStage.stageId;
    state.stageEnteredAt = event.asOfTimestamp;
    if (resolveVoting(definition, currentStage).onEscalation === 'DROP_VOTES') {
      state.stageVotes = (state.stageVotes ?? []).filter((v) => v.stageId !== currentStage.stageId);
    }
    state.assignedApproverIds = approverIds;

    state.history.push({
      fromStatus,
      toStatus: 'PENDING',
      fromStageId,
      toStageId: escalationStage.stageId,
      eventType: 'TICK_SLA',
      actorId: null,
      timestamp: event.asOfTimestamp,
      reason: `SLA breached after ${elapsedHours.toFixed(2)}h${clockNote} (limit: ${currentStage.slaHours}h)`,
      escalated: true
    });

    for (const recipientId of approverIds) {
      state.outboxEffects.push({
        type: 'NOTIFY_ESCALATION',
        recipientId,
        fromStageId: currentStage.stageId,
        toStageId: escalationStage.stageId,
        workflowId: definition.workflowId,
        elapsedHours
      });
    }
    state.outboxEffects.push(
      ...buildStageNotifications(
        definition.workflowId,
        escalationStage,
        approverIds,
        `Escalated from stage '${currentStage.stageId}' after SLA breach`
      )
    );

    auditTrail.push({
      sequence: ++sequence,
      eventType: 'TICK_SLA',
      timestamp: event.asOfTimestamp,
      actorId: null,
      outcome: 'APPLIED',
      fromStatus,
      toStatus: state.status,
      fromStageId,
      toStageId: state.currentStageId,
      details: `Escalated from '${currentStage.stageId}' to '${escalationStage.stageId}' after ${elapsedHours.toFixed(2)}h${clockNote}.`
    });
  };

  for (const event of events) {
    const fromStatus = state.status;
    const fromStageId = state.currentStageId;

    // Idempotency guard for events that carry a key: checked first so
    // replaying an already-processed key is cleanly skipped even if the
    // workflow has since transitioned to a terminal state.
    if ('idempotencyKey' in event) {
      if (state.processedEventKeys.includes(event.idempotencyKey)) {
        auditTrail.push({
          sequence: ++sequence,
          eventType: event.type,
          timestamp: event.timestamp,
          actorId: event.actorId,
          outcome: 'SKIPPED_IDEMPOTENT',
          fromStatus,
          toStatus: state.status,
          fromStageId,
          toStageId: state.currentStageId,
          details: `Duplicate ${event.type} with idempotencyKey '${event.idempotencyKey}' skipped.`
        });
        continue;
      }
    }

    // Terminal-state immutability guard.
    if (isTerminalStatus(state.status, terminalStates)) {
      recordRejection(
        event,
        'TERMINAL_STATE_IMMUTABLE',
        `Workflow is in terminal state '${state.status}' and cannot accept '${event.type}' events.`
      );
      continue;
    }

    // Order guard: a backdated event could otherwise revive an expired delegation.
    // SLA ticks are exempt here because applySlaTick skips stale ones without rejecting.
    if (event.type !== 'TICK_SLA') {
      const eventMs = parseTimestampMs(event.timestamp);
      if (eventMs === null) {
        recordRejection(event, 'INVALID_TIMESTAMP', `Invalid ${event.type} timestamp.`);
        continue;
      }
      if (isBeforeLastEvent(eventMs)) {
        recordRejection(
          event,
          'OUT_OF_ORDER_EVENT',
          `${event.type} at ${event.timestamp} is earlier than the latest event (${state.lastEventAt}).`
        );
        continue;
      }
    }

    const historyLength = state.history.length;

    switch (event.type) {
      case 'SUBMIT': {
        if (state.status !== 'DRAFT') {
          recordRejection(
            event,
            'INVALID_TRANSITION',
            `Cannot SUBMIT workflow from status '${state.status}'.`
          );
          break;
        }

        const data = event.data ?? {};
        const skippedStageIds = checkSubmission(event, data);
        if (skippedStageIds === null) break;
        const firstStage = findNextStage(new Set(), skippedStageIds);
        if (!firstStage) break;

        const submitMs = parseTimestampMs(event.timestamp);
        if (submitMs === null) {
          recordRejection(event, 'INVALID_TIMESTAMP', 'Invalid SUBMIT timestamp.');
          break;
        }

        const { approverIds } = resolveAssignedApprovers(
          firstStage,
          delegations,
          roleAssignments,
          submitMs
        );

        state.status = 'PENDING';
        state.submitterId = event.actorId;
        state.requestData = { ...data };
        state.skippedStageIds = skippedStageIds;
        state.currentStageId = firstStage.stageId;
        state.stageEnteredAt = event.timestamp;
        state.assignedApproverIds = approverIds;

        state.history.push({
          fromStatus,
          toStatus: 'PENDING',
          fromStageId: null,
          toStageId: firstStage.stageId,
          eventType: 'SUBMIT',
          actorId: event.actorId,
          timestamp: event.timestamp,
          escalated: false
        });

        state.outboxEffects.push(
          ...buildStageNotifications(definition.workflowId, firstStage, approverIds)
        );

        auditTrail.push({
          sequence: ++sequence,
          eventType: 'SUBMIT',
          timestamp: event.timestamp,
          actorId: event.actorId,
          outcome: 'APPLIED',
          fromStatus,
          toStatus: state.status,
          fromStageId,
          toStageId: state.currentStageId,
          details:
            `Submitted by '${event.actorId}' into stage '${firstStage.stageId}'.` +
            (skippedStageIds.length > 0
              ? ` Stages not needed for this request: ${skippedStageIds.join(', ')}.`
              : '')
        });
        break;
      }

      case 'APPROVE': {
        if (state.status !== 'PENDING' || !state.currentStageId) {
          recordRejection(
            event,
            'INVALID_TRANSITION',
            `Cannot APPROVE workflow from status '${state.status}'.`
          );
          break;
        }

        if (event.stageId !== state.currentStageId) {
          recordRejection(
            event,
            'STAGE_MISMATCH',
            `APPROVE targeted stage '${event.stageId}', but workflow is at stage '${state.currentStageId}'.`
          );
          break;
        }

        const currentStage = findStage(definition, state.currentStageId);
        if (!currentStage) {
          recordRejection(
            event,
            'INVALID_WORKFLOW_DEFINITION',
            `Stage '${state.currentStageId}' does not exist in workflow definition.`
          );
          break;
        }

        if (isBarredSubmitter(event.actorId, currentStage)) {
          recordRejection(
            event,
            'SELF_APPROVAL_FORBIDDEN',
            `Submitter '${event.actorId}' cannot approve their own request at stage '${currentStage.stageId}'.`
          );
          break;
        }

        const approveMs = parseTimestampMs(event.timestamp);
        if (approveMs === null) {
          recordRejection(event, 'INVALID_TIMESTAMP', 'Invalid APPROVE timestamp.');
          break;
        }

        // Approver / delegation authorization check.
        const auth = checkApproverAuthorization(
          event.actorId,
          currentStage,
          delegations,
          roleAssignments,
          state.activeDelegations,
          approveMs
        );
        if (!auth.authorized) {
          recordRejection(event, auth.code, auth.message);
          break;
        }

        if (!castVote(event, currentStage, approveMs)) break;

        state.processedEventKeys.push(event.idempotencyKey);

        const completedStages = resolveCompletedStages(state.history, currentStage.stageId);
        const nextStage = findNextStage(completedStages, state.skippedStageIds ?? []);
        if (nextStage) {
          const { approverIds: resolved } = resolveAssignedApprovers(
            nextStage,
            delegations,
            roleAssignments,
            approveMs
          );
          const approverIds = withoutVoters(nextStage.stageId, resolved);

          state.status = 'PENDING';
          state.currentStageId = nextStage.stageId;
          state.stageEnteredAt = event.timestamp;
          state.stageVotes = (state.stageVotes ?? []).filter(
            (v) => !completedStages.has(v.stageId)
          );
          state.assignedApproverIds = approverIds;

          state.history.push({
            fromStatus,
            toStatus: 'PENDING',
            fromStageId,
            toStageId: nextStage.stageId,
            eventType: 'APPROVE',
            actorId: event.actorId,
            timestamp: event.timestamp,
            ...(event.comment !== undefined ? { reason: event.comment } : {}),
            escalated: false
          });

          state.outboxEffects.push(
            ...buildStageNotifications(definition.workflowId, nextStage, approverIds)
          );

          auditTrail.push({
            sequence: ++sequence,
            eventType: 'APPROVE',
            timestamp: event.timestamp,
            actorId: event.actorId,
            outcome: 'APPLIED',
            fromStatus,
            toStatus: state.status,
            fromStageId,
            toStageId: state.currentStageId,
            details: `Stage '${currentStage.stageId}' approved by '${event.actorId}'; advanced to '${nextStage.stageId}'.`
          });
        } else {
          state.status = 'APPROVED';
          state.currentStageId = null;
          state.stageEnteredAt = null;
          state.assignedApproverIds = [];
          state.stageVotes = [];

          state.history.push({
            fromStatus,
            toStatus: 'APPROVED',
            fromStageId,
            toStageId: null,
            eventType: 'APPROVE',
            actorId: event.actorId,
            timestamp: event.timestamp,
            ...(event.comment !== undefined ? { reason: event.comment } : {}),
            escalated: false
          });

          if (state.submitterId) {
            state.outboxEffects.push({
              type: 'NOTIFY_SUBMITTER',
              recipientId: state.submitterId,
              status: 'APPROVED',
              workflowId: definition.workflowId,
              ...(event.comment !== undefined ? { reason: event.comment } : {})
            });
          }

          auditTrail.push({
            sequence: ++sequence,
            eventType: 'APPROVE',
            timestamp: event.timestamp,
            actorId: event.actorId,
            outcome: 'APPLIED',
            fromStatus,
            toStatus: state.status,
            fromStageId,
            toStageId: null,
            details: `Final stage '${currentStage.stageId}' approved by '${event.actorId}'; workflow APPROVED.`
          });
        }
        break;
      }

      case 'REJECT': {
        if (state.status !== 'PENDING' || !state.currentStageId) {
          recordRejection(
            event,
            'INVALID_TRANSITION',
            `Cannot REJECT workflow from status '${state.status}'.`
          );
          break;
        }

        if (event.stageId !== state.currentStageId) {
          recordRejection(
            event,
            'STAGE_MISMATCH',
            `REJECT targeted stage '${event.stageId}', but workflow is at stage '${state.currentStageId}'.`
          );
          break;
        }

        const currentStage = findStage(definition, state.currentStageId);
        if (!currentStage) {
          recordRejection(
            event,
            'INVALID_WORKFLOW_DEFINITION',
            `Stage '${state.currentStageId}' does not exist in workflow definition.`
          );
          break;
        }

        const rejectMs = parseTimestampMs(event.timestamp);
        if (rejectMs === null) {
          recordRejection(event, 'INVALID_TIMESTAMP', 'Invalid REJECT timestamp.');
          break;
        }

        const auth = checkApproverAuthorization(
          event.actorId,
          currentStage,
          delegations,
          roleAssignments,
          state.activeDelegations,
          rejectMs
        );
        if (!auth.authorized) {
          recordRejection(event, auth.code, auth.message);
          break;
        }

        if (!castVote(event, currentStage, rejectMs)) break;

        state.processedEventKeys.push(event.idempotencyKey);
        state.status = 'REJECTED';
        state.currentStageId = null;
        state.stageEnteredAt = null;
        state.assignedApproverIds = [];
        state.stageVotes = [];

        state.history.push({
          fromStatus,
          toStatus: 'REJECTED',
          fromStageId,
          toStageId: null,
          eventType: 'REJECT',
          actorId: event.actorId,
          timestamp: event.timestamp,
          reason: event.reason,
          escalated: false
        });

        if (state.submitterId) {
          state.outboxEffects.push({
            type: 'NOTIFY_SUBMITTER',
            recipientId: state.submitterId,
            status: 'REJECTED',
            workflowId: definition.workflowId,
            reason: event.reason
          });
        }

        auditTrail.push({
          sequence: ++sequence,
          eventType: 'REJECT',
          timestamp: event.timestamp,
          actorId: event.actorId,
          outcome: 'APPLIED',
          fromStatus,
          toStatus: state.status,
          fromStageId,
          toStageId: null,
          details: `Stage '${currentStage.stageId}' rejected by '${event.actorId}': ${event.reason}`
        });
        break;
      }

      case 'REQUEST_CHANGES': {
        if (state.status !== 'PENDING' || !state.currentStageId) {
          recordRejection(
            event,
            'INVALID_TRANSITION',
            `Cannot request changes to a workflow with status '${state.status}'.`
          );
          break;
        }

        if (event.stageId !== state.currentStageId) {
          recordRejection(
            event,
            'STAGE_MISMATCH',
            `REQUEST_CHANGES targeted stage '${event.stageId}', but workflow is at stage '${state.currentStageId}'.`
          );
          break;
        }

        const currentStage = findStage(definition, state.currentStageId);
        if (!currentStage) {
          recordRejection(
            event,
            'INVALID_WORKFLOW_DEFINITION',
            `Stage '${state.currentStageId}' does not exist in workflow definition.`
          );
          break;
        }

        if (isBarredSubmitter(event.actorId, currentStage)) {
          recordRejection(
            event,
            'SELF_APPROVAL_FORBIDDEN',
            `Submitter '${event.actorId}' cannot send back their own request at stage '${currentStage.stageId}'.`
          );
          break;
        }

        const changesMs = parseTimestampMs(event.timestamp);
        if (changesMs === null) {
          recordRejection(event, 'INVALID_TIMESTAMP', 'Invalid REQUEST_CHANGES timestamp.');
          break;
        }

        const auth = checkApproverAuthorization(
          event.actorId,
          currentStage,
          delegations,
          roleAssignments,
          state.activeDelegations,
          changesMs
        );
        if (!auth.authorized) {
          recordRejection(event, auth.code, auth.message);
          break;
        }

        if (!resolveChanges(definition, currentStage).allowed) {
          recordRejection(
            event,
            'CHANGES_NOT_ALLOWED',
            `Stage '${currentStage.stageId}' cannot send requests back for changes.`
          );
          break;
        }

        state.processedEventKeys.push(event.idempotencyKey);
        state.status = 'CHANGES_REQUESTED';
        // With no current stage, SLA checks are skipped while the submitter has the request.
        state.currentStageId = null;
        state.stageEnteredAt = null;
        state.assignedApproverIds = [];
        // Votes were cast on a version of the request that is about to change.
        state.stageVotes = [];

        state.history.push({
          fromStatus,
          toStatus: 'CHANGES_REQUESTED',
          fromStageId,
          toStageId: null,
          eventType: 'REQUEST_CHANGES',
          actorId: event.actorId,
          timestamp: event.timestamp,
          reason: event.reason,
          escalated: false
        });

        if (state.submitterId) {
          state.outboxEffects.push({
            type: 'NOTIFY_CHANGES_REQUESTED',
            recipientId: state.submitterId,
            stageId: currentStage.stageId,
            workflowId: definition.workflowId,
            reason: event.reason
          });
        }

        auditTrail.push({
          sequence: ++sequence,
          eventType: 'REQUEST_CHANGES',
          timestamp: event.timestamp,
          actorId: event.actorId,
          outcome: 'APPLIED',
          fromStatus,
          toStatus: state.status,
          fromStageId,
          toStageId: null,
          details: `Stage '${currentStage.stageId}' sent the request back for changes: ${event.reason}`
        });
        break;
      }

      case 'RESUBMIT': {
        if (state.status !== 'CHANGES_REQUESTED') {
          recordRejection(
            event,
            'INVALID_TRANSITION',
            `Cannot RESUBMIT workflow from status '${state.status}'.`
          );
          break;
        }

        if (event.actorId !== state.submitterId) {
          recordRejection(
            event,
            'NOT_SUBMITTER',
            `Only the submitter can resubmit this request, not '${event.actorId}'.`
          );
          break;
        }

        const resubmitMs = parseTimestampMs(event.timestamp);
        if (resubmitMs === null) {
          recordRejection(event, 'INVALID_TIMESTAMP', 'Invalid RESUBMIT timestamp.');
          break;
        }

        const previousData = state.requestData ?? {};
        const data = event.data ?? previousData;
        const skippedStageIds = checkSubmission(event, data);
        if (skippedStageIds === null) break;

        const sentBackBy = state.history.findLast((h) => h.eventType === 'REQUEST_CHANGES');
        const { onResubmit } = resolveChanges(
          definition,
          findStage(definition, sentBackBy?.fromStageId ?? null)
        );
        const resumeStage =
          onResubmit === 'RESUME'
            ? findNextStage(resolveCompletedStages(state.history), skippedStageIds)
            : undefined;
        const restarted = resumeStage === undefined;
        const nextStage = resumeStage ?? findNextStage(new Set(), skippedStageIds);
        if (!nextStage) break;

        const { approverIds } = resolveAssignedApprovers(
          nextStage,
          delegations,
          roleAssignments,
          resubmitMs
        );

        state.processedEventKeys.push(event.idempotencyKey);
        state.status = 'PENDING';
        state.requestData = { ...data };
        state.skippedStageIds = skippedStageIds;
        state.currentStageId = nextStage.stageId;
        state.stageEnteredAt = event.timestamp;
        state.assignedApproverIds = approverIds;

        state.history.push({
          fromStatus,
          toStatus: 'PENDING',
          fromStageId: null,
          toStageId: nextStage.stageId,
          eventType: 'RESUBMIT',
          actorId: event.actorId,
          timestamp: event.timestamp,
          ...(event.comment !== undefined ? { reason: event.comment } : {}),
          escalated: false,
          restarted,
          ...(event.data !== undefined ? { previousData } : {})
        });

        state.outboxEffects.push(
          ...buildStageNotifications(
            definition.workflowId,
            nextStage,
            approverIds,
            event.comment ?? 'Resubmitted after changes'
          )
        );

        auditTrail.push({
          sequence: ++sequence,
          eventType: 'RESUBMIT',
          timestamp: event.timestamp,
          actorId: event.actorId,
          outcome: 'APPLIED',
          fromStatus,
          toStatus: state.status,
          fromStageId: null,
          toStageId: nextStage.stageId,
          details:
            `Resubmitted by '${event.actorId}' into stage '${nextStage.stageId}'` +
            (restarted ? '; every approval is needed again.' : '; finished stages stay approved.')
        });
        break;
      }

      case 'DELEGATE': {
        if (state.status !== 'PENDING' || !state.currentStageId) {
          recordRejection(
            event,
            'INVALID_TRANSITION',
            `Cannot DELEGATE workflow from status '${state.status}'.`
          );
          break;
        }

        if (event.stageId !== state.currentStageId) {
          recordRejection(
            event,
            'STAGE_MISMATCH',
            `DELEGATE targeted stage '${event.stageId}', but workflow is at stage '${state.currentStageId}'.`
          );
          break;
        }

        const currentStage = findStage(definition, state.currentStageId);
        if (!currentStage) {
          recordRejection(
            event,
            'INVALID_WORKFLOW_DEFINITION',
            `Stage '${state.currentStageId}' does not exist in workflow definition.`
          );
          break;
        }

        if (!currentStage.allowDelegation) {
          recordRejection(
            event,
            'DELEGATION_NOT_ALLOWED',
            `Stage '${currentStage.stageId}' does not permit delegation.`
          );
          break;
        }

        const tsMs = parseTimestampMs(event.timestamp);
        const expiresMs = parseTimestampMs(event.expiresAt);
        if (tsMs === null || expiresMs === null) {
          recordRejection(event, 'INVALID_TIMESTAMP', 'Invalid DELEGATE timestamp or expiresAt.');
          break;
        }

        if (expiresMs <= tsMs) {
          recordRejection(
            event,
            'DELEGATION_EXPIRED',
            'Delegation expiresAt must be strictly after timestamp.'
          );
          break;
        }

        const auth = checkApproverAuthorization(
          event.fromActorId,
          currentStage,
          delegations,
          roleAssignments,
          state.activeDelegations,
          tsMs
        );
        if (!auth.authorized) {
          recordRejection(event, auth.code, auth.message);
          break;
        }

        state.activeDelegations.push({
          fromActorId: event.fromActorId,
          toActorId: event.toActorId,
          stageId: event.stageId,
          createdAt: event.timestamp,
          expiresAt: event.expiresAt
        });

        if (!state.assignedApproverIds.includes(event.toActorId)) {
          state.assignedApproverIds.push(event.toActorId);
        }

        state.history.push({
          fromStatus,
          toStatus: 'PENDING',
          fromStageId,
          toStageId: state.currentStageId,
          eventType: 'DELEGATE',
          actorId: event.fromActorId,
          timestamp: event.timestamp,
          reason: `Delegated to '${event.toActorId}' until ${event.expiresAt}`,
          escalated: false
        });

        state.outboxEffects.push({
          type: 'NOTIFY_DELEGATE',
          recipientId: event.toActorId,
          fromActorId: event.fromActorId,
          stageId: event.stageId,
          workflowId: definition.workflowId,
          expiresAt: event.expiresAt
        });

        auditTrail.push({
          sequence: ++sequence,
          eventType: 'DELEGATE',
          timestamp: event.timestamp,
          actorId: event.fromActorId,
          outcome: 'APPLIED',
          fromStatus,
          toStatus: state.status,
          fromStageId,
          toStageId: state.currentStageId,
          details: `Delegated stage '${event.stageId}' from '${event.fromActorId}' to '${event.toActorId}'.`
        });
        break;
      }

      case 'CANCEL': {
        if (isTerminalStatus(state.status, DEFAULT_TERMINAL_STATES)) {
          recordRejection(
            event,
            'INVALID_TRANSITION',
            `Cannot CANCEL workflow from status '${state.status}'.`
          );
          break;
        }

        // A DRAFT has no recorded owner yet, so only submitted requests can be checked.
        const mayCancel =
          state.submitterId === null ||
          event.actorId === state.submitterId ||
          (definition.cancellerRoles ?? []).some((role) =>
            resolveRoleMembers(role, roleAssignments).includes(event.actorId)
          );
        if (!mayCancel) {
          recordRejection(
            event,
            'UNAUTHORIZED_CANCELLER',
            `Actor '${event.actorId}' is neither the submitter nor a member of a canceller role.`
          );
          break;
        }

        state.status = 'CANCELLED';
        state.currentStageId = null;
        state.stageEnteredAt = null;
        state.assignedApproverIds = [];
        state.stageVotes = [];

        state.history.push({
          fromStatus,
          toStatus: 'CANCELLED',
          fromStageId,
          toStageId: null,
          eventType: 'CANCEL',
          actorId: event.actorId,
          timestamp: event.timestamp,
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
          escalated: false
        });

        if (state.submitterId) {
          state.outboxEffects.push({
            type: 'NOTIFY_SUBMITTER',
            recipientId: state.submitterId,
            status: 'CANCELLED',
            workflowId: definition.workflowId,
            ...(event.reason !== undefined ? { reason: event.reason } : {})
          });
        }

        auditTrail.push({
          sequence: ++sequence,
          eventType: 'CANCEL',
          timestamp: event.timestamp,
          actorId: event.actorId,
          outcome: 'APPLIED',
          fromStatus,
          toStatus: state.status,
          fromStageId,
          toStageId: null,
          details: `Workflow cancelled by '${event.actorId}'.`
        });
        break;
      }

      case 'TICK_SLA': {
        applySlaTick(event);
        break;
      }
    }

    // Every accepted event adds history; rejected ones must not move the clock.
    if (event.type !== 'TICK_SLA' && state.history.length > historyLength) {
      state.lastEventAt = event.timestamp;
    }
  }

  // If a top-level `asOfTimestamp` is provided and the workflow is still PENDING,
  // perform a deterministic SLA check at that timestamp.
  if (asOfTimestamp !== undefined && state.status === 'PENDING') {
    applySlaTick({ type: 'TICK_SLA', asOfTimestamp });
  }

  state.snapshotId = computeSnapshotId({
    definition,
    initialState: initialState ?? null,
    events,
    delegations,
    roleAssignments: input.roleAssignments,
    asOfTimestamp: asOfTimestamp ?? null
  });

  return {
    state,
    rejectedEvents,
    auditTrail
  };
}
