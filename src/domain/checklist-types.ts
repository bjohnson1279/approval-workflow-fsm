import type {
  ApproveEvent,
  AuditOutcome,
  DelegateEvent,
  DelegationRule,
  OutboxEffect,
  RejectEvent,
  RejectionCode,
  RequestChangesEvent,
  RequestData,
  ResubmitEvent,
  RoleAssignments,
  WorkCalendar,
  WorkflowDefinition,
  WorkflowState
} from './types.js';

export type ChecklistStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';

/**
 * WAITING: a dependency is unfinished. OPEN: ready to work on. BLOCKED: someone reported a
 * problem. AWAITING_APPROVAL: work is done and its approval workflow is running.
 */
export type TaskStatus =
  | 'WAITING'
  | 'OPEN'
  | 'BLOCKED'
  | 'AWAITING_APPROVAL'
  | 'DONE'
  | 'SKIPPED';

export type TaskOwner =
  | { type: 'NEW_HIRE' }
  | { type: 'ACTORS'; actorIds: readonly string[] }
  | { type: 'ROLE'; role: string };

/** NEW_HIRE is the person being onboarded; TASK_OWNER is whoever completes the task. */
export type DocumentSigner = 'NEW_HIRE' | 'TASK_OWNER';

export interface DocumentRequirement {
  documentType: string;
  signatures?: readonly DocumentSigner[];
}

export interface SubmittedDocument {
  documentType: string;
  /** Pointer to the stored file, such as a URL or storage key. Never the contents. */
  reference: string;
  signedBy?: string[];
}

export interface ChecklistTaskDefinition {
  taskId: string;
  name: string;
  owner: TaskOwner;
  /** Defaults to true. The checklist completes once every required task is done or skipped. */
  required?: boolean;
  dependsOn?: readonly string[];
  /** Days from the start date; negative means before it. */
  dueOffsetDays?: number;
  /**
   * Which days `dueOffsetDays` counts. Defaults to WORKING if the checklist has a calendar,
   * otherwise CALENDAR.
   */
  dueDayType?: 'WORKING' | 'CALENDAR';
  /** Overrides the checklist's `reminderDaysBefore`. An empty list turns reminders off. */
  reminderDaysBefore?: readonly number[];
  requiredDocuments?: readonly DocumentRequirement[];
  /** When set, completing the task submits this workflow, and approval finishes the task. */
  approval?: WorkflowDefinition;
}

export interface ChecklistDefinition {
  checklistId: string;
  name: string;
  tasks: readonly ChecklistTaskDefinition[];
  /** When people work. Task approvals use it too, unless they have their own. */
  calendar?: WorkCalendar;
  /**
   * Remind a task's owners this many days before its due date, counted like the due date itself.
   * 0 is the due date. Off by default.
   */
  reminderDaysBefore?: readonly number[];
  /** Roles that may skip any task, unblock tasks, move the start date and cancel. */
  managerRoles?: readonly string[];
}

export interface StartChecklistEvent {
  type: 'START';
  actorId: string;
  newHireId: string;
  /** Calendar date, YYYY-MM-DD. */
  startDate: string;
  timestamp: string;
}

interface TaskEventBase {
  actorId: string;
  taskId: string;
  timestamp: string;
  idempotencyKey: string;
}

export interface CompleteTaskEvent extends TaskEventBase {
  type: 'COMPLETE_TASK';
  documents?: SubmittedDocument[];
  /** Request data for the task's approval workflow. */
  approvalData?: RequestData;
  comment?: string;
}

export interface SkipTaskEvent extends TaskEventBase {
  type: 'SKIP_TASK';
  reason: string;
}

export interface BlockTaskEvent extends TaskEventBase {
  type: 'BLOCK_TASK';
  reason: string;
}

export interface UnblockTaskEvent extends TaskEventBase {
  type: 'UNBLOCK_TASK';
}

export interface TaskApprovalEvent {
  type: 'TASK_APPROVAL';
  taskId: string;
  approval:
    | ApproveEvent
    | RejectEvent
    | RequestChangesEvent
    | ResubmitEvent
    | DelegateEvent;
}

export interface ChangeStartDateEvent {
  type: 'CHANGE_START_DATE';
  actorId: string;
  startDate: string;
  timestamp: string;
}

export interface CancelChecklistEvent {
  type: 'CANCEL';
  actorId: string;
  timestamp: string;
  reason?: string;
}

export interface TickChecklistEvent {
  type: 'TICK';
  /**
   * Due dates are compared with the date this is in the checklist's calendar or, without one,
   * the date written here in its own UTC offset.
   */
  asOfTimestamp: string;
}

export type ChecklistEvent =
  | StartChecklistEvent
  | CompleteTaskEvent
  | SkipTaskEvent
  | BlockTaskEvent
  | UnblockTaskEvent
  | TaskApprovalEvent
  | ChangeStartDateEvent
  | CancelChecklistEvent
  | TickChecklistEvent;

interface TaskEffectBase {
  recipientId: string;
  checklistId: string;
  taskId: string;
}

export type ChecklistEffect =
  | (TaskEffectBase & { type: 'NOTIFY_TASK_READY'; dueDate: string | null })
  | (TaskEffectBase & { type: 'NOTIFY_TASK_OVERDUE'; dueDate: string })
  | (TaskEffectBase & { type: 'REMIND_TASK_OWNER'; dueDate: string })
  | (TaskEffectBase & { type: 'NOTIFY_DUE_DATE_CHANGED'; dueDate: string })
  | (TaskEffectBase & { type: 'NOTIFY_TASK_BLOCKED'; reason: string })
  | {
      type: 'NOTIFY_CHECKLIST_COMPLETED';
      recipientId: string;
      checklistId: string;
    }
  | {
      type: 'NOTIFY_CHECKLIST_CANCELLED';
      recipientId: string;
      checklistId: string;
      reason?: string;
    }
  /** An effect from a task's approval workflow, tagged with the task it belongs to. */
  | { type: 'TASK_APPROVAL_EFFECT'; checklistId: string; taskId: string; effect: OutboxEffect };

export interface ChecklistTaskState {
  taskId: string;
  status: TaskStatus;
  /** Who can act on the task now, from this call's definition and roleAssignments. */
  assigneeIds: string[];
  dueDate: string | null;
  completedBy: string | null;
  completedAt: string | null;
  /** Why the task is blocked or was skipped. */
  reason: string | null;
  documents: SubmittedDocument[];
  /** The due date already reported as overdue, so each due date is reported once. */
  overdueNotifiedFor: string | null;
  /** The day the owners last heard the due date, so that no reminder repeats it. */
  lastRemindedOn?: string | null | undefined;
  /** One approval workflow per submission; the last one is current. */
  approvals: WorkflowState[];
}

export interface ChecklistHistoryEntry {
  eventType: ChecklistEvent['type'];
  taskId: string | null;
  actorId: string | null;
  timestamp: string;
  details: string;
}

export interface ChecklistState {
  snapshotId: string;
  status: ChecklistStatus;
  initiatorId: string | null;
  newHireId: string | null;
  startDate: string | null;
  completedAt: string | null;
  tasks: ChecklistTaskState[];
  processedEventKeys: string[];
  lastEventAt: string | null;
  history: ChecklistHistoryEntry[];
  /** Effects produced by this evaluation only. */
  outboxEffects: ChecklistEffect[];
}

export type ChecklistRejectionCode =
  | RejectionCode
  | 'INVALID_CHECKLIST_DEFINITION'
  | 'INVALID_START_DATE'
  | 'INVALID_CHECKLIST_STATUS'
  | 'INVALID_TASK_STATUS'
  | 'UNKNOWN_TASK'
  | 'UNAUTHORIZED_ACTOR'
  | 'MISSING_DOCUMENT';

export interface RejectedChecklistEvent {
  event: ChecklistEvent;
  code: ChecklistRejectionCode;
  message: string;
}

export interface ChecklistAuditEntry {
  sequence: number;
  eventType: ChecklistEvent['type'];
  taskId: string | null;
  timestamp: string;
  actorId: string | null;
  outcome: AuditOutcome;
  fromStatus: ChecklistStatus;
  toStatus: ChecklistStatus;
  details: string;
}

export interface EvaluateChecklistInput {
  definition: ChecklistDefinition;
  initialState?: ChecklistState;
  events: readonly ChecklistEvent[];
  /** Out-of-office rules, applied to task approvals. */
  delegations?: readonly DelegationRule[];
  roleAssignments?: RoleAssignments;
}

export interface EvaluateChecklistResult {
  state: ChecklistState;
  rejectedEvents: RejectedChecklistEvent[];
  auditTrail: ChecklistAuditEntry[];
}
