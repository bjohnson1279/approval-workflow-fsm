import { createHash, randomUUID } from 'node:crypto';
import { ProblemError } from '../api/problem.js';
import {
  evaluateWorkflow,
  type OutboxEffect,
  type RejectionCode,
  type RequestData,
  type StageDefinition,
  type WorkCalendar,
  type WorkflowDefinition,
  type WorkflowEvent,
  type WorkflowState
} from '../domain/index.js';
import { countWorkingDays, MANAGER_ROLE } from './leave-policy.js';
import type { Notification, Person, Store, StoredRequest } from './store.js';

const MAX_ATTEMPTS = 4;
const MAX_LEAVE_DAYS = 366;
const TICK_BATCH = 10;

export interface LeaveForm {
  leaveType: string;
  startDate: string;
  endDate: string;
  note?: string | undefined;
}

export type LeaveAction =
  | { type: 'APPROVE'; stageId: string; comment?: string | undefined }
  | { type: 'REJECT' | 'REQUEST_CHANGES'; stageId: string; reason: string }
  | { type: 'RESUBMIT'; leave?: LeaveForm | undefined; comment?: string | undefined }
  | { type: 'CANCEL'; reason?: string | undefined };

export interface DeadlineCheckResult {
  checked: number;
  changed: number;
  failures: Array<{ requestId: string; error: unknown }>;
}

const STATUS_BY_CODE: Partial<Record<RejectionCode, number>> = {
  UNAUTHORIZED_APPROVER: 403,
  UNAUTHORIZED_CANCELLER: 403,
  SELF_APPROVAL_FORBIDDEN: 403,
  NOT_SUBMITTER: 403,
  TERMINAL_STATE_IMMUTABLE: 409,
  INVALID_TRANSITION: 409,
  STAGE_MISMATCH: 409,
  ALREADY_DECIDED: 409,
  CHANGES_NOT_ALLOWED: 409,
  INVALID_REQUEST_DATA: 422,
  NO_APPLICABLE_STAGE: 422
};

const hash = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export class LeaveService {
  constructor(
    private readonly store: Store,
    private readonly policy: WorkflowDefinition & { calendar: WorkCalendar },
    private readonly now: () => Date = () => new Date()
  ) {}

  /** Creates the request, or returns the existing one when the same submission is retried. */
  async submit(
    actorId: string,
    idempotencyKey: string,
    form: LeaveForm
  ): Promise<{ request: StoredRequest; created: boolean }> {
    const submitter = await this.store.getPerson(actorId);
    if (!submitter) {
      throw new ProblemError(403, 'UNKNOWN_PERSON', 'You are not in the employee directory.');
    }

    const id = hash([actorId, idempotencyKey]).slice(0, 32);
    const fingerprint = hash([form.leaveType, form.startDate, form.endDate, form.note ?? null]);
    const existing = await this.findRetried(id, fingerprint);
    if (existing) return { request: existing, created: false };

    const data = toRequestData(this.policy.calendar, form);
    const createdAt = this.now().toISOString();
    const roleAssignments = await this.resolveRoles(this.policy, submitter);
    const { state, rejectedEvents } = evaluateWorkflow({
      definition: this.policy,
      roleAssignments,
      events: [{ type: 'SUBMIT', actorId, timestamp: createdAt, data }]
    });
    throwIfRejected(rejectedEvents);
    assertCanBeApproved(this.policy, state, roleAssignments);

    const request: StoredRequest = {
      id,
      version: 1,
      submitterId: actorId,
      createdAt,
      fingerprint,
      definition: this.policy,
      state: { ...state, outboxEffects: [] }
    };
    const notifications = toNotifications(request, state.outboxEffects, createdAt);
    if (await this.store.saveRequest(request, notifications)) return { request, created: true };

    const winner = await this.findRetried(id, fingerprint);
    if (winner) return { request: winner, created: false };
    throw busy();
  }

  async get(actorId: string, id: string): Promise<StoredRequest> {
    return (await this.load(actorId, id)).request;
  }

  async act(
    actorId: string,
    id: string,
    idempotencyKey: string,
    action: LeaveAction
  ): Promise<StoredRequest> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { request, roleAssignments } = await this.load(actorId, id);
      const { definition, state: initialState } = request;

      const lastEntry = initialState.history.at(-1);
      const alreadyCancelled =
        action.type === 'CANCEL' && lastEntry?.eventType === 'CANCEL' && lastEntry.actorId === actorId;
      if (alreadyCancelled) return request;

      const timestamp = this.timestampFor(initialState);
      const event = toEvent(actorId, idempotencyKey, action, timestamp, () =>
        action.type === 'RESUBMIT' && action.leave
          ? toRequestData(definition.calendar ?? this.policy.calendar, action.leave)
          : undefined
      );
      const { state, rejectedEvents, auditTrail } = evaluateWorkflow({
        definition,
        initialState,
        roleAssignments,
        events: [event]
      });
      throwIfRejected(rejectedEvents);
      if (action.type === 'RESUBMIT') assertCanBeApproved(definition, state, roleAssignments);
      if (auditTrail.every((entry) => entry.outcome !== 'APPLIED')) return request;

      const next = await this.save(request, state, timestamp);
      if (next) return next;
    }
    throw busy();
  }

  /** Sends due reminders and escalates late approvals. Safe to run at any time, or twice. */
  async checkDeadlines(): Promise<DeadlineCheckResult> {
    const ids = await this.store.listOpenRequestIds();
    const result: DeadlineCheckResult = { checked: ids.length, changed: 0, failures: [] };
    for (let i = 0; i < ids.length; i += TICK_BATCH) {
      await Promise.all(
        ids.slice(i, i + TICK_BATCH).map(async (requestId) => {
          try {
            if (await this.checkDeadline(requestId)) result.changed++;
          } catch (error) {
            // One broken request must not stop the others.
            result.failures.push({ requestId, error });
          }
        })
      );
    }
    return result;
  }

  private async checkDeadline(id: string): Promise<boolean> {
    const request = await this.store.getRequest(id);
    if (!request) return false;
    const submitter = await this.store.getPerson(request.submitterId);
    const timestamp = this.timestampFor(request.state);
    const roleAssignments = await this.resolveRoles(request.definition, submitter);
    const { state, auditTrail, rejectedEvents } = evaluateWorkflow({
      definition: request.definition,
      initialState: request.state,
      roleAssignments,
      events: [{ type: 'TICK_SLA', asOfTimestamp: timestamp }]
    });
    // Expected: the last stage is late and has nowhere to escalate, or the request just ended.
    const problem = rejectedEvents.find(
      (r) => r.code !== 'NO_ESCALATION_STAGE' && r.code !== 'TERMINAL_STATE_IMMUTABLE'
    );
    if (problem) throw new Error(`${problem.code}: ${problem.message}`);
    if (auditTrail.every((entry) => entry.outcome !== 'APPLIED')) return false;
    // Escalating to nobody would strand the request, so it stays with the late approver.
    const escalatedTo =
      state.currentStageId !== request.state.currentStageId
        ? request.definition.stages.find((stage) => stage.stageId === state.currentStageId)
        : undefined;
    if (escalatedTo && !hasApprover(escalatedTo, state.submitterId, roleAssignments)) return false;
    // If someone acted meanwhile, the next check looks again.
    return (await this.save(request, state, timestamp)) !== null;
  }

  private async save(
    previous: StoredRequest,
    state: WorkflowState,
    timestamp: string
  ): Promise<StoredRequest | null> {
    const next: StoredRequest = {
      ...previous,
      version: previous.version + 1,
      state: { ...state, outboxEffects: [] }
    };
    const notifications = toNotifications(next, state.outboxEffects, timestamp);
    return (await this.store.saveRequest(next, notifications)) ? next : null;
  }

  /** Loads a request for someone involved in it. Anyone else can't tell that it exists. */
  private async load(
    actorId: string,
    id: string
  ): Promise<{ request: StoredRequest; roleAssignments: Record<string, string[]> }> {
    const request = await this.store.getRequest(id);
    if (request) {
      const submitter = await this.store.getPerson(request.submitterId);
      const roleAssignments = await this.resolveRoles(request.definition, submitter);
      const isInvolved =
        request.submitterId === actorId ||
        request.state.history.some((entry) => entry.actorId === actorId) ||
        request.definition.stages.some((stage) => stage.approverIds?.includes(actorId)) ||
        Object.values(roleAssignments).some((members) => members.includes(actorId));
      if (isInvolved) return { request, roleAssignments };
    }
    throw new ProblemError(404, 'NOT_FOUND', 'There is no such leave request.');
  }

  private async findRetried(id: string, fingerprint: string): Promise<StoredRequest | null> {
    const existing = await this.store.getRequest(id);
    if (existing && existing.fingerprint !== fingerprint) {
      throw new ProblemError(
        422,
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used for a different leave request.'
      );
    }
    return existing;
  }

  private async resolveRoles(
    definition: WorkflowDefinition,
    submitter: Person | null
  ): Promise<Record<string, string[]>> {
    const roles = new Set([
      ...definition.stages.map((stage) => stage.approverRole),
      ...(definition.cancellerRoles ?? [])
    ]);
    const entries = await Promise.all(
      [...roles].map(async (role): Promise<[string, string[]]> => {
        if (role !== MANAGER_ROLE) return [role, await this.store.getRoleMembers(role)];
        return [role, submitter?.managerId ? [submitter.managerId] : []];
      })
    );
    return Object.fromEntries(entries);
  }

  /** The current time, but never before the last event: server clocks differ slightly. */
  private timestampFor(state: WorkflowState): string {
    const last = state.lastEventAt ? Date.parse(state.lastEventAt) : 0;
    return new Date(Math.max(this.now().getTime(), last)).toISOString();
  }
}

/** Whether this person may not decide on the stage because the request is their own. */
export function isOwnRequest(
  stage: StageDefinition | undefined,
  submitterId: string | null,
  personId: string
): boolean {
  // With ALL, the engine's own voting settings decide whether the submitter takes part.
  return personId === submitterId && !stage?.allowSelfApproval && stage?.requiredApprovals !== 'ALL';
}

function hasApprover(
  stage: StageDefinition,
  submitterId: string | null,
  roleAssignments: Record<string, string[]>
): boolean {
  const approvers = stage.approverIds?.length
    ? stage.approverIds
    : (roleAssignments[stage.approverRole] ?? []);
  return approvers.some((id) => stage.allowSelfApproval || id !== submitterId);
}

/** The engine lets a stage without approvers wait, so refuse the request while someone can fix it. */
function assertCanBeApproved(
  definition: WorkflowDefinition,
  state: WorkflowState,
  roleAssignments: Record<string, string[]>
): void {
  const stuck = definition.stages.find(
    (stage) =>
      !state.skippedStageIds?.includes(stage.stageId) &&
      !hasApprover(stage, state.submitterId, roleAssignments)
  );
  if (stuck) {
    throw new ProblemError(
      422,
      'NO_APPROVER',
      `Nobody can approve the step '${stuck.name ?? stuck.stageId}' for you. Ask HR to update the directory.`
    );
  }
}

function busy(): ProblemError {
  return new ProblemError(409, 'BUSY', 'The request is being changed by someone else. Try again.');
}

function toRequestData(calendar: WorkCalendar, form: LeaveForm): RequestData {
  const refuse = (detail: string): ProblemError => new ProblemError(422, 'INVALID_DATES', detail);
  const days = (Date.parse(form.endDate) - Date.parse(form.startDate)) / 86_400_000;
  if (days < 0) throw refuse('The leave ends before it starts.');
  if (days > MAX_LEAVE_DAYS) throw refuse(`Leave can't be longer than ${MAX_LEAVE_DAYS} days.`);
  const workingDays = countWorkingDays(calendar, form.startDate, form.endDate);
  if (workingDays === 0) throw refuse('There are no working days between those dates.');
  return {
    leaveType: form.leaveType,
    startDate: form.startDate,
    endDate: form.endDate,
    workingDays,
    ...(form.note ? { note: form.note } : {})
  };
}

function toEvent(
  actorId: string,
  idempotencyKey: string,
  action: LeaveAction,
  timestamp: string,
  getData: () => RequestData | undefined
): WorkflowEvent {
  if (action.type === 'CANCEL') {
    return {
      type: 'CANCEL',
      actorId,
      timestamp,
      ...(action.reason ? { reason: action.reason } : {})
    };
  }
  const stageId = action.type === 'RESUBMIT' ? null : action.stageId;
  // Keys belong to one person and one kind of action, so they can't swallow someone else's.
  const key = hash([actorId, action.type, stageId, idempotencyKey]);
  const base = { actorId, timestamp, idempotencyKey: key };
  switch (action.type) {
    case 'APPROVE':
      return {
        ...base,
        type: 'APPROVE',
        stageId: action.stageId,
        ...(action.comment ? { comment: action.comment } : {})
      };
    case 'REJECT':
    case 'REQUEST_CHANGES':
      return { ...base, type: action.type, stageId: action.stageId, reason: action.reason };
    case 'RESUBMIT': {
      const data = getData();
      return {
        ...base,
        type: 'RESUBMIT',
        ...(data ? { data } : {}),
        ...(action.comment ? { comment: action.comment } : {})
      };
    }
  }
}

function throwIfRejected(
  rejectedEvents: ReadonlyArray<{ code: RejectionCode; message: string }>
): void {
  const rejection = rejectedEvents[0];
  if (!rejection) return;
  const status = STATUS_BY_CODE[rejection.code];
  if (!status) throw new Error(`${rejection.code}: ${rejection.message}`);
  throw new ProblemError(status, rejection.code, rejection.message);
}

function toNotifications(
  request: StoredRequest,
  effects: readonly OutboxEffect[],
  createdAt: string
): Notification[] {
  const escalatedTo = new Set(
    effects.filter((e) => e.type === 'NOTIFY_ESCALATION').map((e) => e.recipientId)
  );
  return effects
    .filter((effect) => {
      // An escalation also asks for approval. One message is enough.
      if (effect.type === 'NOTIFY_APPROVER' && escalatedTo.has(effect.recipientId)) return false;
      const asksForDecision =
        effect.type === 'NOTIFY_APPROVER' ||
        effect.type === 'NOTIFY_ESCALATION' ||
        effect.type === 'REMIND_APPROVER';
      if (!asksForDecision) return true;
      const stageId = effect.type === 'NOTIFY_ESCALATION' ? effect.toStageId : effect.stageId;
      const stage = request.definition.stages.find((s) => s.stageId === stageId);
      return !isOwnRequest(stage, request.submitterId, effect.recipientId);
    })
    .map((effect) => ({ id: randomUUID(), requestId: request.id, effect, createdAt }));
}
