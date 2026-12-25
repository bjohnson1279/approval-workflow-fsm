export type TerminalStatus = 'APPROVED' | 'REJECTED' | 'CANCELLED';

/** CHANGES_REQUESTED: sent back to the submitter, who can resubmit or cancel. */
export type WorkflowStatus = 'DRAFT' | 'PENDING' | 'CHANGES_REQUESTED' | TerminalStatus;

export const DEFAULT_TERMINAL_STATES: readonly TerminalStatus[] = [
  'APPROVED',
  'REJECTED',
  'CANCELLED'
] as const;

export type RequestValue = string | number | boolean;

/** What the request is about, keyed by the names declared in the definition's `fields`. */
export type RequestData = Record<string, RequestValue>;

export interface FieldDefinition {
  name: string;
  /** `date` is a calendar date, YYYY-MM-DD. */
  type: 'number' | 'string' | 'boolean' | 'date';
  required?: boolean;
  /** For string fields only. */
  allowedValues?: string[];
}

export interface RuleComparison {
  field: string;
  op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in';
  /** A list for `in`, otherwise a single value of the field's type. */
  value: RequestValue | RequestValue[];
}

export type StageCondition =
  | { all: readonly RuleComparison[] }
  | { any: readonly RuleComparison[] };

export interface VotingSettings {
  /**
   * FINAL (default): one rejection rejects the request. COUNTED: a rejection is one vote, and
   * the request is rejected once the stage can no longer get the approvals it needs.
   */
  rejection?: 'FINAL' | 'COUNTED';
  /**
   * Whether ALL includes a submitter who is also an approver. Defaults to INCLUDED if the stage
   * has `allowSelfApproval`, otherwise EXCLUDED. INCLUDED lets them approve alongside the
   * others, but never as the only approver unless `allowSelfApproval` is set.
   */
  submitterInAll?: 'EXCLUDED' | 'INCLUDED';
  /**
   * What happens to a stage's votes when it escalates. DROP_VOTES (default) discards them.
   * KEEP_VOTES keeps them in case the request comes back to the stage.
   */
  onEscalation?: 'DROP_VOTES' | 'KEEP_VOTES';
}

export interface ChangeSettings {
  /** Whether approvers can send a request back for changes. Defaults to true. */
  allowed?: boolean;
  /**
   * RESTART (default): a resubmitted request needs every approval again. RESUME: finished stages
   * stay approved, even if the data changed, and the request continues from the first stage that
   * still needs approval. It restarts anyway if no stage would be left to review the changes.
   */
  onResubmit?: 'RESTART' | 'RESUME';
}

/** Reminders are sent by SLA checks, at most one per check, and count time as the stage's SLA does. */
export interface ReminderSettings {
  /**
   * Remind waiting approvers when this many hours are left. Values that aren't below the stage's
   * `slaHours` are ignored. Off by default; an empty list turns it off for a stage.
   */
  hoursBeforeDeadline?: readonly number[];
  /** Remind a submitter who was asked for changes each time this many hours pass. 0 is off. */
  changesEveryHours?: number;
}

export type Weekday = 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN';

export interface WorkCalendar {
  /** IANA name, such as America/Denver. */
  timeZone: string;
  /** Defaults to Monday to Friday. */
  workDays?: readonly Weekday[];
  /** Local times, HH:MM. Defaults to 09:00 to 17:00. An end of 24:00 means midnight. */
  hours?: { start: string; end: string };
  /** Dates nobody works, YYYY-MM-DD. */
  holidays?: readonly string[];
}

export interface StageDefinition {
  stageId: string;
  name?: string;
  approverRole: string;
  approverIds?: readonly string[];
  slaHours: number;
  /**
   * What `slaHours` counts: WORKING hours of the definition's calendar, or all ELAPSED hours.
   * Defaults to WORKING if the definition has a calendar, otherwise ELAPSED.
   */
  slaClock?: 'WORKING' | 'ELAPSED';
  escalationStageId?: string;
  allowDelegation: boolean;
  allowSelfApproval?: boolean;
  /** The stage is needed only when this matches the request data. Without it, always. */
  when?: StageCondition;
  /** How many different people must approve, or ALL of the stage's approvers. Defaults to 1. */
  requiredApprovals?: number | 'ALL';
  /** Overrides the definition's `votingDefaults` for this stage. */
  voting?: VotingSettings;
  /** Overrides the definition's `changeDefaults` for requests this stage sends back. */
  changes?: ChangeSettings;
  /** Overrides the definition's `reminderDefaults` for this stage. */
  reminders?: ReminderSettings;
}

export interface WorkflowDefinition {
  workflowId: string;
  name: string;
  stages: readonly StageDefinition[];
  /** When people work. With it, SLAs count working hours unless a stage sets `slaClock`. */
  calendar?: WorkCalendar;
  /** The data a request may carry. Undeclared data is refused. */
  fields?: readonly FieldDefinition[];
  /** Voting settings for every stage that doesn't set its own. */
  votingDefaults?: VotingSettings;
  /** Settings for sending requests back, for every stage that doesn't set its own. */
  changeDefaults?: ChangeSettings;
  /** Reminder settings for every stage that doesn't set its own. */
  reminderDefaults?: ReminderSettings;
  terminalStates?: readonly TerminalStatus[];
  /** Roles that may cancel a submitted request, in addition to its submitter. */
  cancellerRoles?: readonly string[];
}

export interface SubmitEvent {
  type: 'SUBMIT';
  actorId: string;
  timestamp: string;
  data?: RequestData;
}

export interface ApproveEvent {
  type: 'APPROVE';
  actorId: string;
  stageId: string;
  timestamp: string;
  idempotencyKey: string;
  comment?: string;
}

export interface RejectEvent {
  type: 'REJECT';
  actorId: string;
  stageId: string;
  timestamp: string;
  idempotencyKey: string;
  reason: string;
}

export interface RequestChangesEvent {
  type: 'REQUEST_CHANGES';
  actorId: string;
  stageId: string;
  timestamp: string;
  idempotencyKey: string;
  reason: string;
}

export interface ResubmitEvent {
  type: 'RESUBMIT';
  actorId: string;
  timestamp: string;
  idempotencyKey: string;
  /** Replaces all of the request data. Leave it out to keep the data as it was. */
  data?: RequestData;
  comment?: string;
}

export interface DelegateEvent {
  type: 'DELEGATE';
  fromActorId: string;
  toActorId: string;
  stageId: string;
  timestamp: string;
  expiresAt: string;
}

export interface CancelEvent {
  type: 'CANCEL';
  actorId: string;
  timestamp: string;
  reason?: string;
}

export interface TickSlaEvent {
  type: 'TICK_SLA';
  asOfTimestamp: string;
}

export type WorkflowEvent =
  | SubmitEvent
  | ApproveEvent
  | RejectEvent
  | RequestChangesEvent
  | ResubmitEvent
  | DelegateEvent
  | CancelEvent
  | TickSlaEvent;

export interface DelegationRule {
  fromActorId: string;
  toActorId: string;
  startAt: string;
  endAt: string;
}

/** Maps a role name to the actor IDs that hold it. */
export type RoleAssignments = Readonly<Record<string, readonly string[]>>;

export interface ActiveStageDelegation {
  fromActorId: string;
  toActorId: string;
  stageId: string;
  createdAt: string;
  expiresAt: string;
}

export interface StageVote {
  stageId: string;
  decision: 'APPROVE' | 'REJECT';
  actorId: string;
  /** The stage approvers this person could speak for when they voted. */
  onBehalfOf: string[];
  timestamp: string;
}

export interface TransitionEntry {
  fromStatus: WorkflowStatus;
  toStatus: WorkflowStatus;
  fromStageId: string | null;
  toStageId: string | null;
  eventType: WorkflowEvent['type'];
  actorId: string | null;
  timestamp: string;
  reason?: string;
  escalated: boolean;
  /** Set on RESUBMIT when earlier approvals no longer count. */
  restarted?: boolean;
  /** Set on RESUBMIT when it replaced the request data, so the old values stay on record. */
  previousData?: RequestData;
}

export interface NotifyApproverEffect {
  type: 'NOTIFY_APPROVER';
  recipientId: string;
  stageId: string;
  workflowId: string;
  reason?: string;
}

export interface NotifySubmitterEffect {
  type: 'NOTIFY_SUBMITTER';
  recipientId: string;
  status: TerminalStatus;
  workflowId: string;
  reason?: string;
}

export interface NotifyChangesRequestedEffect {
  type: 'NOTIFY_CHANGES_REQUESTED';
  recipientId: string;
  stageId: string;
  workflowId: string;
  reason: string;
}

export interface RemindApproverEffect {
  type: 'REMIND_APPROVER';
  recipientId: string;
  stageId: string;
  workflowId: string;
  /** Hours left before the deadline. Working hours if the stage's SLA counts those. */
  hoursLeft: number;
}

export interface RemindSubmitterEffect {
  type: 'REMIND_SUBMITTER';
  recipientId: string;
  /** The stage that asked for changes. */
  stageId: string;
  workflowId: string;
  hoursWaiting: number;
  /** What the approver asked for. */
  reason?: string;
}

export interface NotifyDelegateEffect {
  type: 'NOTIFY_DELEGATE';
  recipientId: string;
  fromActorId: string;
  stageId: string;
  workflowId: string;
  expiresAt: string;
}

export interface NotifyEscalationEffect {
  type: 'NOTIFY_ESCALATION';
  recipientId: string;
  fromStageId: string;
  toStageId: string;
  workflowId: string;
  /** Working hours if the stage's SLA counts those. */
  elapsedHours: number;
}

export type OutboxEffect =
  | NotifyApproverEffect
  | NotifySubmitterEffect
  | NotifyChangesRequestedEffect
  | NotifyDelegateEffect
  | NotifyEscalationEffect
  | RemindApproverEffect
  | RemindSubmitterEffect;

export interface WorkflowState {
  snapshotId: string;
  status: WorkflowStatus;
  submitterId: string | null;
  /** Data given at submission. Absent on state saved by older versions. */
  requestData?: RequestData | undefined;
  /** Stages this request does not need, decided from its data at submission. */
  skippedStageIds?: string[] | undefined;
  currentStageId: string | null;
  stageEnteredAt: string | null;
  assignedApproverIds: string[];
  /** Votes that have not settled a stage yet. */
  stageVotes?: StageVote[] | undefined;
  activeDelegations: ActiveStageDelegation[];
  processedEventKeys: string[];
  history: TransitionEntry[];
  /** Latest accepted event or SLA check time. Absent on state saved by older versions. */
  lastEventAt?: string | null | undefined;
  /** When the latest reminder was sent, so that none is repeated. */
  lastReminderAt?: string | null | undefined;
  /** Effects produced by this evaluation only; effects in a supplied initialState are not repeated. */
  outboxEffects: OutboxEffect[];
}

export type RejectionCode =
  | 'TERMINAL_STATE_IMMUTABLE'
  | 'SELF_APPROVAL_FORBIDDEN'
  | 'INVALID_TRANSITION'
  | 'STAGE_MISMATCH'
  | 'UNAUTHORIZED_APPROVER'
  | 'UNAUTHORIZED_CANCELLER'
  | 'OUT_OF_ORDER_EVENT'
  | 'DELEGATION_NOT_ALLOWED'
  | 'DELEGATION_EXPIRED'
  | 'NO_ESCALATION_STAGE'
  | 'INVALID_WORKFLOW_DEFINITION'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_REQUEST_DATA'
  | 'NO_APPLICABLE_STAGE'
  | 'ALREADY_DECIDED'
  | 'CHANGES_NOT_ALLOWED'
  | 'NOT_SUBMITTER';

export interface RejectedEvent {
  event: WorkflowEvent;
  code: RejectionCode;
  message: string;
}

export type AuditOutcome = 'APPLIED' | 'SKIPPED_IDEMPOTENT' | 'REJECTED' | 'NOOP';

export interface AuditEntry {
  sequence: number;
  eventType: WorkflowEvent['type'];
  timestamp: string;
  actorId: string | null;
  outcome: AuditOutcome;
  fromStatus: WorkflowStatus;
  toStatus: WorkflowStatus;
  fromStageId: string | null;
  toStageId: string | null;
  details: string;
}

export interface EvaluateWorkflowInput {
  definition: WorkflowDefinition;
  initialState?: WorkflowState;
  events: readonly WorkflowEvent[];
  delegations?: readonly DelegationRule[];
  /** Role membership, supplied by a trusted caller. Used for stages without approverIds. */
  roleAssignments?: RoleAssignments;
  asOfTimestamp?: string;
}

export interface EvaluateWorkflowResult {
  state: WorkflowState;
  rejectedEvents: RejectedEvent[];
  auditTrail: AuditEntry[];
}
