export type TerminalStatus = 'APPROVED' | 'REJECTED' | 'CANCELLED';

export type WorkflowStatus = 'DRAFT' | 'PENDING' | TerminalStatus;

export const DEFAULT_TERMINAL_STATES: readonly TerminalStatus[] = [
  'APPROVED',
  'REJECTED',
  'CANCELLED'
] as const;

export interface StageDefinition {
  stageId: string;
  name?: string;
  approverRole: string;
  approverIds?: readonly string[];
  slaHours: number;
  escalationStageId?: string;
  allowDelegation: boolean;
  allowSelfApproval?: boolean;
}

export interface WorkflowDefinition {
  workflowId: string;
  name: string;
  stages: readonly StageDefinition[];
  terminalStates?: readonly TerminalStatus[];
  /** Roles that may cancel a submitted request, in addition to its submitter. */
  cancellerRoles?: readonly string[];
}

export interface SubmitEvent {
  type: 'SUBMIT';
  actorId: string;
  timestamp: string;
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
  elapsedHours: number;
}

export type OutboxEffect =
  | NotifyApproverEffect
  | NotifySubmitterEffect
  | NotifyDelegateEffect
  | NotifyEscalationEffect;

export interface WorkflowState {
  snapshotId: string;
  status: WorkflowStatus;
  submitterId: string | null;
  currentStageId: string | null;
  stageEnteredAt: string | null;
  assignedApproverIds: string[];
  activeDelegations: ActiveStageDelegation[];
  processedEventKeys: string[];
  history: TransitionEntry[];
  /** Latest accepted event or SLA check time. Absent on state saved by older versions. */
  lastEventAt?: string | null | undefined;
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
  | 'INVALID_TIMESTAMP';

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
