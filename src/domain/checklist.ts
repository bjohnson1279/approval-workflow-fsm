import { addWorkDays, findCalendarError, getLocalDate } from './calendar.js';
import { computeSnapshotId } from './canonical.js';
import type {
  CancelChecklistEvent,
  ChangeStartDateEvent,
  ChecklistAuditEntry,
  ChecklistDefinition,
  ChecklistEffect,
  ChecklistEvent,
  ChecklistRejectionCode,
  ChecklistState,
  ChecklistTaskDefinition,
  ChecklistTaskState,
  CompleteTaskEvent,
  DocumentSigner,
  EvaluateChecklistInput,
  EvaluateChecklistResult,
  RejectedChecklistEvent,
  StartChecklistEvent,
  SkipTaskEvent,
  TaskApprovalEvent,
  TaskStatus,
  TickChecklistEvent
} from './checklist-types.js';
import { evaluateWorkflow } from './engine.js';
import { isCalendarDate, parseTimestampMs, resolveRoleMembers } from './shared.js';
import type { WorkflowEvent, WorkflowState } from './types.js';

const MS_PER_DAY = 86_400_000;

/** Lets a checklist cancellation close its running approvals under the real actor's name. */
const CHECKLIST_CANCELLER_ROLE = '__CHECKLIST_CANCELLER__';

/** The result of trying one event: rejected without changes, or applied (possibly a no-op). */
type Outcome =
  | { ok: false; code: ChecklistRejectionCode; message: string }
  | { ok: true; details: string; noop?: boolean };

const reject = (code: ChecklistRejectionCode, message: string): Outcome => ({
  ok: false,
  code,
  message
});
const applied = (details: string): Outcome => ({ ok: true, details });

const isSettled = (status: TaskStatus): boolean => status === 'DONE' || status === 'SKIPPED';

function computeDueDate(
  { calendar }: ChecklistDefinition,
  task: ChecklistTaskDefinition,
  startDate: string
): string | null {
  if (task.dueOffsetDays === undefined) return null;
  if (calendar && task.dueDayType !== 'CALENDAR') {
    return addWorkDays(calendar, startDate, task.dueOffsetDays);
  }
  const ms = Date.parse(`${startDate}T00:00:00.000Z`) + task.dueOffsetDays * MS_PER_DAY;
  return new Date(ms).toISOString().slice(0, 10);
}

/** The days on which a task's owners should be reminded of its due date. */
function getReminderDates(
  { calendar, reminderDaysBefore = [] }: ChecklistDefinition,
  task: ChecklistTaskDefinition,
  dueDate: string
): string[] {
  const shift = (days: number): string =>
    calendar && task.dueDayType !== 'CALENDAR'
      ? addWorkDays(calendar, dueDate, -days)
      : new Date(Date.parse(`${dueDate}T00:00:00.000Z`) - days * MS_PER_DAY)
          .toISOString()
          .slice(0, 10);
  // Zero is always the due date itself, even if a calendar change made that a day off.
  return (task.reminderDaysBefore ?? reminderDaysBefore).map((days) =>
    days === 0 ? dueDate : shift(days)
  );
}

function findDefinitionError(definition: ChecklistDefinition): string | null {
  if (definition.tasks.length === 0) return 'Checklist must declare at least one task.';

  const calendarError = findCalendarError(definition.calendar);
  if (calendarError !== null) return calendarError;
  const dayTask = definition.calendar
    ? undefined
    : definition.tasks.find((t) => t.dueDayType === 'WORKING');
  if (dayTask) {
    return `Task '${dayTask.taskId}' counts working days, but the checklist has no calendar.`;
  }

  const dependencies = new Map<string, readonly string[]>();
  for (const task of definition.tasks) {
    if (dependencies.has(task.taskId)) return `Task id '${task.taskId}' is repeated.`;
    dependencies.set(task.taskId, task.dependsOn ?? []);
  }
  for (const [taskId, dependsOn] of dependencies) {
    const unknown = dependsOn.find((id) => !dependencies.has(id));
    if (unknown !== undefined) return `Task '${taskId}' depends on unknown task '${unknown}'.`;
  }

  // Repeatedly remove tasks whose dependencies are gone; anything left is in or behind a cycle.
  const remaining = new Map(dependencies);
  let removed = true;
  while (removed) {
    removed = false;
    for (const [taskId, dependsOn] of remaining) {
      if (!dependsOn.some((id) => remaining.has(id))) {
        remaining.delete(taskId);
        removed = true;
      }
    }
  }
  return remaining.size > 0
    ? `Tasks form a dependency cycle: ${[...remaining.keys()].join(', ')}.`
    : null;
}

function findStateMismatch(definition: ChecklistDefinition, state: ChecklistState): string | null {
  if (state.status === 'NOT_STARTED') return null;
  const defined = new Set(definition.tasks.map((t) => t.taskId));
  const saved = new Set(state.tasks.map((t) => t.taskId));
  return defined.size === saved.size && [...defined].every((id) => saved.has(id))
    ? null
    : 'The saved tasks do not match the definition the checklist was started with.';
}

function cloneState(initialState?: ChecklistState): ChecklistState {
  if (initialState) {
    // Earlier effects were already handed to the caller; repeating them would notify twice.
    return { ...structuredClone(initialState), outboxEffects: [] };
  }
  return {
    snapshotId: '',
    status: 'NOT_STARTED',
    initiatorId: null,
    newHireId: null,
    startDate: null,
    completedAt: null,
    tasks: [],
    processedEventKeys: [],
    lastEventAt: null,
    history: [],
    outboxEffects: []
  };
}

function getTimestamp(event: ChecklistEvent): string {
  if (event.type === 'TICK') return event.asOfTimestamp;
  return event.type === 'TASK_APPROVAL' ? event.approval.timestamp : event.timestamp;
}

function getActorId(event: ChecklistEvent): string | null {
  if (event.type === 'TICK') return null;
  if (event.type !== 'TASK_APPROVAL') return event.actorId;
  return event.approval.type === 'DELEGATE' ? event.approval.fromActorId : event.approval.actorId;
}

function getIdempotencyKey(event: ChecklistEvent): string | null {
  const source = event.type === 'TASK_APPROVAL' ? event.approval : event;
  return 'idempotencyKey' in source ? source.idempotencyKey : null;
}

/** Who has to act on an approval now: its approvers, or the submitter if it was sent back. */
function waitingOn(approval: WorkflowState): string[] {
  if (approval.status === 'CHANGES_REQUESTED') {
    return approval.submitterId === null ? [] : [approval.submitterId];
  }
  return [...approval.assignedApproverIds];
}

/**
 * Pure, zero-I/O deterministic evaluator for onboarding checklists. Tasks run in parallel
 * unless `dependsOn` orders them, and a task can hand off to an approval workflow.
 */
export function evaluateChecklist(input: EvaluateChecklistInput): EvaluateChecklistResult {
  const { definition, initialState, events, delegations = [], roleAssignments = {} } = input;
  const state = cloneState(initialState);
  const rejectedEvents: RejectedChecklistEvent[] = [];
  const auditTrail: ChecklistAuditEntry[] = [];
  const definitions = new Map(definition.tasks.map((t) => [t.taskId, t]));
  const definitionError = findDefinitionError(definition) ?? findStateMismatch(definition, state);

  const emit = (...effects: ChecklistEffect[]): void => {
    state.outboxEffects.push(...effects);
  };

  const resolveOwners = (task: ChecklistTaskDefinition): readonly string[] => {
    switch (task.owner.type) {
      case 'NEW_HIRE':
        return state.newHireId === null ? [] : [state.newHireId];
      case 'ACTORS':
        return task.owner.actorIds;
      case 'ROLE':
        return resolveRoleMembers(task.owner.role, roleAssignments);
    }
  };

  const isManager = (actorId: string): boolean =>
    (definition.managerRoles ?? []).some((role) =>
      resolveRoleMembers(role, roleAssignments).includes(actorId)
    );

  const notifyOwners = (
    task: ChecklistTaskDefinition,
    build: (base: { recipientId: string; checklistId: string; taskId: string }) => ChecklistEffect
  ): void => {
    for (const recipientId of new Set(resolveOwners(task))) {
      emit(build({ recipientId, checklistId: definition.checklistId, taskId: task.taskId }));
    }
  };

  const findTask = (
    taskId: string
  ): { task: ChecklistTaskDefinition; taskState: ChecklistTaskState } | null => {
    const task = definitions.get(taskId);
    const taskState = state.tasks.find((t) => t.taskId === taskId);
    return task && taskState ? { task, taskState } : null;
  };

  /** The date a timestamp falls on, in the calendar's time zone or else its own offset. */
  const getDate = (timestamp: string): string => {
    const ms = parseTimestampMs(timestamp);
    return definition.calendar && ms !== null
      ? getLocalDate(definition.calendar, ms)
      : timestamp.slice(0, 10);
  };

  /** Opens tasks whose dependencies are finished, then checks whether the checklist is done. */
  const advance = (timestamp: string): void => {
    const settled = new Set(state.tasks.filter((t) => isSettled(t.status)).map((t) => t.taskId));

    for (const taskState of state.tasks) {
      const task = definitions.get(taskState.taskId);
      if (!task || taskState.status !== 'WAITING') continue;
      if (!(task.dependsOn ?? []).every((id) => settled.has(id))) continue;
      taskState.status = 'OPEN';
      taskState.lastRemindedOn = getDate(timestamp);
      notifyOwners(task, (base) => ({
        ...base,
        type: 'NOTIFY_TASK_READY',
        dueDate: taskState.dueDate
      }));
    }

    if (state.status !== 'IN_PROGRESS') return;
    const required = definition.tasks.filter((t) => t.required !== false);
    // A checklist made only of optional tasks finishes when all of them do.
    const mustSettle = required.length > 0 ? required : definition.tasks;
    if (!mustSettle.every((t) => settled.has(t.taskId))) return;

    state.status = 'COMPLETED';
    state.completedAt = timestamp;
    if (state.initiatorId !== null) {
      emit({
        type: 'NOTIFY_CHECKLIST_COMPLETED',
        recipientId: state.initiatorId,
        checklistId: definition.checklistId
      });
    }
  };

  /** Runs one event through a task's approval workflow and forwards its notifications. */
  const runApproval = (
    task: ChecklistTaskDefinition,
    current: WorkflowState | undefined,
    event: WorkflowEvent,
    cancellerId?: string
  ): { approval: WorkflowState; rejection: { code: ChecklistRejectionCode; message: string } | undefined } => {
    if (!task.approval) throw new Error(`Task '${task.taskId}' has no approval workflow.`);
    const cancelling = cancellerId !== undefined;
    const approvalDefinition = definition.calendar
      ? { calendar: definition.calendar, ...task.approval }
      : task.approval;
    const result = evaluateWorkflow({
      definition: cancelling
        ? { ...approvalDefinition, cancellerRoles: [CHECKLIST_CANCELLER_ROLE] }
        : approvalDefinition,
      ...(current ? { initialState: current } : {}),
      events: [event],
      delegations,
      roleAssignments: cancelling
        ? { ...roleAssignments, [CHECKLIST_CANCELLER_ROLE]: [cancellerId] }
        : roleAssignments
    });
    emit(
      ...result.state.outboxEffects.map(
        (effect): ChecklistEffect => ({
          type: 'TASK_APPROVAL_EFFECT',
          checklistId: definition.checklistId,
          taskId: task.taskId,
          effect
        })
      )
    );
    // The effects now live on the checklist, so the saved approval must not carry them too.
    return {
      approval: { ...result.state, outboxEffects: [] },
      rejection: result.rejectedEvents[0]
    };
  };

  const start = (event: StartChecklistEvent): Outcome => {
    if (state.status !== 'NOT_STARTED') {
      return reject('INVALID_CHECKLIST_STATUS', `Checklist is already '${state.status}'.`);
    }
    if (!isCalendarDate(event.startDate)) {
      return reject('INVALID_START_DATE', `'${event.startDate}' is not a YYYY-MM-DD date.`);
    }
    state.status = 'IN_PROGRESS';
    state.initiatorId = event.actorId;
    state.newHireId = event.newHireId;
    state.startDate = event.startDate;
    state.tasks = definition.tasks.map((task) => ({
      taskId: task.taskId,
      status: 'WAITING',
      assigneeIds: [],
      dueDate: computeDueDate(definition, task, event.startDate),
      completedBy: null,
      completedAt: null,
      reason: null,
      documents: [],
      overdueNotifiedFor: null,
      approvals: []
    }));
    return applied(`Started for '${event.newHireId}' with start date ${event.startDate}.`);
  };

  const findMissingDocument = (
    task: ChecklistTaskDefinition,
    event: CompleteTaskEvent
  ): string | null => {
    const signerIds: Record<DocumentSigner, string | null> = {
      NEW_HIRE: state.newHireId,
      TASK_OWNER: event.actorId
    };
    for (const { documentType, signatures = [] } of task.requiredDocuments ?? []) {
      const candidates = (event.documents ?? []).filter((d) => d.documentType === documentType);
      if (candidates.length === 0) return `Document '${documentType}' is required.`;
      const signed = candidates.some((d) =>
        signatures.every((signer) => {
          const signerId = signerIds[signer];
          return signerId !== null && (d.signedBy ?? []).includes(signerId);
        })
      );
      if (!signed) {
        return `Document '${documentType}' must be signed by: ${signatures.join(', ')}.`;
      }
    }
    return null;
  };

  const complete = (
    event: CompleteTaskEvent,
    task: ChecklistTaskDefinition,
    taskState: ChecklistTaskState
  ): Outcome => {
    if (!resolveOwners(task).includes(event.actorId)) {
      return reject('UNAUTHORIZED_ACTOR', `'${event.actorId}' does not own task '${task.taskId}'.`);
    }
    if (taskState.status !== 'OPEN') {
      return reject(
        'INVALID_TASK_STATUS',
        `Task '${task.taskId}' is '${taskState.status}' and cannot be completed.`
      );
    }
    if (event.approvalData !== undefined && !task.approval) {
      return reject(
        'INVALID_REQUEST_DATA',
        `Task '${task.taskId}' has no approval to send approvalData to.`
      );
    }
    const missing = findMissingDocument(task, event);
    if (missing !== null) return reject('MISSING_DOCUMENT', missing);

    if (task.approval) {
      const { approval, rejection } = runApproval(task, undefined, {
        type: 'SUBMIT',
        actorId: event.actorId,
        timestamp: event.timestamp,
        ...(event.approvalData !== undefined ? { data: event.approvalData } : {})
      });
      if (rejection) return reject(rejection.code, rejection.message);
      taskState.approvals.push(approval);
      taskState.status = 'AWAITING_APPROVAL';
    } else {
      taskState.status = 'DONE';
    }
    taskState.documents = structuredClone([...(event.documents ?? [])]);
    taskState.completedBy = event.actorId;
    taskState.completedAt = event.timestamp;
    const comment = event.comment === undefined ? '' : ` Comment: ${event.comment}`;
    return applied(
      (task.approval
        ? `Task '${task.taskId}' submitted for approval by '${event.actorId}'.`
        : `Task '${task.taskId}' completed by '${event.actorId}'.`) + comment
    );
  };

  const skip = (
    event: SkipTaskEvent,
    task: ChecklistTaskDefinition,
    taskState: ChecklistTaskState
  ): Outcome => {
    const ownerMaySkip = task.required === false && resolveOwners(task).includes(event.actorId);
    if (!ownerMaySkip && !isManager(event.actorId)) {
      return reject(
        'UNAUTHORIZED_ACTOR',
        `'${event.actorId}' cannot skip task '${task.taskId}'. Owners can skip optional tasks; only managers can skip required ones.`
      );
    }
    if (isSettled(taskState.status) || taskState.status === 'AWAITING_APPROVAL') {
      return reject(
        'INVALID_TASK_STATUS',
        `Task '${task.taskId}' is '${taskState.status}' and cannot be skipped.`
      );
    }
    taskState.status = 'SKIPPED';
    taskState.reason = event.reason;
    return applied(`Task '${task.taskId}' skipped by '${event.actorId}': ${event.reason}`);
  };

  const decideApproval = (
    event: TaskApprovalEvent,
    task: ChecklistTaskDefinition,
    taskState: ChecklistTaskState
  ): Outcome => {
    const current = taskState.approvals.at(-1);
    if (taskState.status !== 'AWAITING_APPROVAL' || !current) {
      return reject('INVALID_TASK_STATUS', `Task '${task.taskId}' is not awaiting approval.`);
    }
    const { approval, rejection } = runApproval(task, current, event.approval);
    if (rejection) return reject(rejection.code, rejection.message);

    taskState.approvals[taskState.approvals.length - 1] = approval;
    if (approval.status === 'APPROVED') {
      taskState.status = 'DONE';
      return applied(`Task '${task.taskId}' approved and done.`);
    }
    if (approval.status === 'REJECTED') {
      // Send it back to the owner. The rejected approval stays in `approvals` for the record.
      taskState.status = 'OPEN';
      taskState.completedBy = null;
      taskState.completedAt = null;
      return applied(`Task '${task.taskId}' was rejected and reopened.`);
    }
    return applied(`Approval of task '${task.taskId}' recorded ${event.approval.type}.`);
  };

  const applyTaskEvent = (
    event: Extract<ChecklistEvent, { taskId: string }>
  ): Outcome => {
    // Optional tasks can still be finished after the required ones complete the checklist.
    if (state.status !== 'IN_PROGRESS' && state.status !== 'COMPLETED') {
      return reject('INVALID_CHECKLIST_STATUS', `Checklist is '${state.status}'.`);
    }
    const found = findTask(event.taskId);
    if (!found) return reject('UNKNOWN_TASK', `Task '${event.taskId}' does not exist.`);
    const { task, taskState } = found;

    switch (event.type) {
      case 'COMPLETE_TASK':
        return complete(event, task, taskState);
      case 'SKIP_TASK':
        return skip(event, task, taskState);
      case 'TASK_APPROVAL':
        return decideApproval(event, task, taskState);
      case 'BLOCK_TASK':
      case 'UNBLOCK_TASK': {
        if (!resolveOwners(task).includes(event.actorId) && !isManager(event.actorId)) {
          return reject(
            'UNAUTHORIZED_ACTOR',
            `'${event.actorId}' neither owns task '${task.taskId}' nor manages the checklist.`
          );
        }
        const from: TaskStatus = event.type === 'BLOCK_TASK' ? 'OPEN' : 'BLOCKED';
        if (taskState.status !== from) {
          return reject(
            'INVALID_TASK_STATUS',
            `Task '${task.taskId}' is '${taskState.status}', not '${from}'.`
          );
        }
        if (event.type === 'UNBLOCK_TASK') {
          taskState.status = 'OPEN';
          taskState.reason = null;
          return applied(`Task '${task.taskId}' unblocked by '${event.actorId}'.`);
        }
        taskState.status = 'BLOCKED';
        taskState.reason = event.reason;
        if (state.initiatorId !== null) {
          emit({
            type: 'NOTIFY_TASK_BLOCKED',
            recipientId: state.initiatorId,
            checklistId: definition.checklistId,
            taskId: task.taskId,
            reason: event.reason
          });
        }
        return applied(`Task '${task.taskId}' blocked by '${event.actorId}': ${event.reason}`);
      }
    }
  };

  const requireActiveManager = (actorId: string): Outcome | null => {
    if (state.status !== 'IN_PROGRESS') {
      return reject('INVALID_CHECKLIST_STATUS', `Checklist is '${state.status}'.`);
    }
    return actorId === state.initiatorId || isManager(actorId)
      ? null
      : reject(
          'UNAUTHORIZED_ACTOR',
          `'${actorId}' neither started nor manages this checklist.`
        );
  };

  const changeStartDate = (event: ChangeStartDateEvent): Outcome => {
    const refusal = requireActiveManager(event.actorId);
    if (refusal) return refusal;
    if (!isCalendarDate(event.startDate)) {
      return reject('INVALID_START_DATE', `'${event.startDate}' is not a YYYY-MM-DD date.`);
    }
    const previous = state.startDate;
    state.startDate = event.startDate;
    for (const taskState of state.tasks) {
      const task = definitions.get(taskState.taskId);
      if (!task || isSettled(taskState.status)) continue;
      const dueDate = computeDueDate(definition, task, event.startDate);
      if (dueDate === null || dueDate === taskState.dueDate) continue;
      taskState.dueDate = dueDate;
      if (taskState.status === 'OPEN' || taskState.status === 'BLOCKED') {
        taskState.lastRemindedOn = getDate(event.timestamp);
        notifyOwners(task, (base) => ({ ...base, type: 'NOTIFY_DUE_DATE_CHANGED', dueDate }));
      }
    }
    return applied(`Start date moved from ${previous} to ${event.startDate}.`);
  };

  const cancel = (event: CancelChecklistEvent): Outcome => {
    const refusal = requireActiveManager(event.actorId);
    if (refusal) return refusal;

    const recipients = new Set<string>(state.initiatorId === null ? [] : [state.initiatorId]);
    for (const taskState of state.tasks) {
      const task = definitions.get(taskState.taskId);
      if (!task) continue;
      if (taskState.status === 'OPEN' || taskState.status === 'BLOCKED') {
        for (const ownerId of resolveOwners(task)) recipients.add(ownerId);
      }
      const current = taskState.approvals.at(-1);
      if (taskState.status === 'AWAITING_APPROVAL' && current) {
        // These people were asked to act, so they need to hear that they no longer have to.
        for (const actorId of waitingOn(current)) recipients.add(actorId);
        const { approval } = runApproval(
          task,
          current,
          {
            type: 'CANCEL',
            actorId: event.actorId,
            timestamp: event.timestamp,
            ...(event.reason !== undefined ? { reason: event.reason } : {})
          },
          event.actorId
        );
        taskState.approvals[taskState.approvals.length - 1] = approval;
      }
    }
    state.status = 'CANCELLED';
    for (const recipientId of recipients) {
      emit({
        type: 'NOTIFY_CHECKLIST_CANCELLED',
        recipientId,
        checklistId: definition.checklistId,
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      });
    }
    const reason = event.reason === undefined ? '' : `: ${event.reason}`;
    return applied(`Cancelled by '${event.actorId}'${reason}`);
  };

  const tick = (event: TickChecklistEvent): Outcome => {
    if (state.status !== 'IN_PROGRESS' && state.status !== 'COMPLETED') {
      return { ok: true, noop: true, details: `Checklist is '${state.status}'; nothing to check.` };
    }
    const today = getDate(event.asOfTimestamp);
    const changes: string[] = [];

    for (const taskState of state.tasks) {
      const task = definitions.get(taskState.taskId);
      if (!task) continue;

      const { dueDate } = taskState;
      if (
        (taskState.status === 'OPEN' || taskState.status === 'BLOCKED') &&
        dueDate !== null &&
        today > dueDate &&
        taskState.overdueNotifiedFor !== dueDate
      ) {
        taskState.overdueNotifiedFor = dueDate;
        notifyOwners(task, (base) => ({ ...base, type: 'NOTIFY_TASK_OVERDUE', dueDate }));
        changes.push(`'${task.taskId}' is overdue`);
      }

      if (taskState.status === 'OPEN' && dueDate !== null && today <= dueDate) {
        const last = taskState.lastRemindedOn ?? '';
        const isDue = getReminderDates(definition, task, dueDate).some(
          (date) => date > last && date <= today
        );
        if (isDue) {
          taskState.lastRemindedOn = today;
          notifyOwners(task, (base) => ({ ...base, type: 'REMIND_TASK_OWNER', dueDate }));
          changes.push(`reminded the owners of '${task.taskId}'`);
        }
      }

      const current = taskState.approvals.at(-1);
      if (taskState.status === 'AWAITING_APPROVAL' && current) {
        const { approval } = runApproval(task, current, {
          type: 'TICK_SLA',
          asOfTimestamp: event.asOfTimestamp
        });
        if (approval.currentStageId !== current.currentStageId) {
          changes.push(`approval of '${task.taskId}' escalated`);
        } else if (approval.lastReminderAt !== (current.lastReminderAt ?? null)) {
          changes.push(`sent a reminder about the approval of '${task.taskId}'`);
        }
        taskState.approvals[taskState.approvals.length - 1] = approval;
      }
    }
    return changes.length > 0
      ? applied(`Checked due dates: ${changes.join('; ')}.`)
      : { ok: true, noop: true, details: 'Nothing newly due.' };
  };

  const applyEvent = (event: ChecklistEvent): Outcome => {
    switch (event.type) {
      case 'START':
        return start(event);
      case 'CHANGE_START_DATE':
        return changeStartDate(event);
      case 'CANCEL':
        return cancel(event);
      case 'TICK':
        return tick(event);
      default:
        return applyTaskEvent(event);
    }
  };

  for (const event of events) {
    const timestamp = getTimestamp(event);
    const actorId = getActorId(event);
    const taskId = 'taskId' in event ? event.taskId : null;
    const fromStatus = state.status;

    const audit = (outcome: ChecklistAuditEntry['outcome'], details: string): void => {
      auditTrail.push({
        sequence: auditTrail.length + 1,
        eventType: event.type,
        taskId,
        timestamp,
        actorId,
        outcome,
        fromStatus,
        toStatus: state.status,
        details
      });
    };
    const recordRejection = (code: ChecklistRejectionCode, message: string): void => {
      rejectedEvents.push({ event, code, message });
      audit('REJECTED', `${code}: ${message}`);
    };

    if (definitionError !== null) {
      recordRejection('INVALID_CHECKLIST_DEFINITION', definitionError);
      continue;
    }

    const idempotencyKey = getIdempotencyKey(event);
    if (idempotencyKey !== null && state.processedEventKeys.includes(idempotencyKey)) {
      audit('SKIPPED_IDEMPOTENT', `Duplicate idempotencyKey '${idempotencyKey}' skipped.`);
      continue;
    }

    const timestampMs = parseTimestampMs(timestamp);
    if (timestampMs === null) {
      recordRejection('INVALID_TIMESTAMP', `Invalid ${event.type} timestamp.`);
      continue;
    }
    const lastMs = state.lastEventAt === null ? null : parseTimestampMs(state.lastEventAt);
    if (lastMs !== null && timestampMs < lastMs) {
      const message = `${event.type} at ${timestamp} is earlier than the latest event (${state.lastEventAt}).`;
      // A late scheduler run is harmless; a backdated action is not.
      if (event.type === 'TICK') audit('NOOP', message);
      else recordRejection('OUT_OF_ORDER_EVENT', message);
      continue;
    }

    const outcome = applyEvent(event);
    if (!outcome.ok) {
      recordRejection(outcome.code, outcome.message);
      continue;
    }

    if (state.status !== 'NOT_STARTED') state.lastEventAt = timestamp;
    if (idempotencyKey !== null) state.processedEventKeys.push(idempotencyKey);
    if (state.status === 'IN_PROGRESS' || state.status === 'COMPLETED') advance(timestamp);
    if (!outcome.noop) {
      state.history.push({
        eventType: event.type,
        taskId,
        actorId,
        timestamp,
        details: outcome.details
      });
    }
    audit(outcome.noop ? 'NOOP' : 'APPLIED', outcome.details);
  }

  for (const taskState of state.tasks) {
    const task = definitions.get(taskState.taskId);
    if (!task) continue;
    const active = state.status === 'IN_PROGRESS' || state.status === 'COMPLETED';
    if (!active || isSettled(taskState.status)) {
      taskState.assigneeIds = [];
    } else if (taskState.status === 'AWAITING_APPROVAL') {
      const approval = taskState.approvals.at(-1);
      taskState.assigneeIds = approval ? waitingOn(approval) : [];
    } else {
      taskState.assigneeIds = [...new Set(resolveOwners(task))];
    }
  }

  state.snapshotId = computeSnapshotId({
    definition,
    initialState: initialState ?? null,
    events,
    delegations,
    roleAssignments
  });

  return { state, rejectedEvents, auditTrail };
}
