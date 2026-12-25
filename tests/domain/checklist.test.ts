import { describe, expect, it } from 'vitest';
import {
  evaluateChecklist,
  type ChecklistDefinition,
  type ChecklistEvent,
  type ChecklistState,
  type ChecklistTaskDefinition,
  type EvaluateChecklistResult,
  type SubmittedDocument
} from '../../src/domain/index.js';

const T0 = Date.parse('2026-06-01T09:00:00.000Z');
const at = (hours: number): string => new Date(T0 + hours * 3_600_000).toISOString();

const roleAssignments = { IT: ['it-1', 'it-2'], PAYROLL: ['pay-1'], HR: ['hr-1'] };

const task = (
  taskId: string,
  extra: Partial<ChecklistTaskDefinition> = {}
): ChecklistTaskDefinition => ({
  taskId,
  name: taskId,
  owner: { type: 'ROLE', role: 'IT' },
  ...extra
});

const define = (tasks: ChecklistTaskDefinition[]): ChecklistDefinition => ({
  checklistId: 'onboard',
  name: 'Onboarding',
  managerRoles: ['HR'],
  tasks
});

const start: ChecklistEvent = {
  type: 'START',
  actorId: 'boss',
  newHireId: 'newbie',
  startDate: '2026-06-15',
  timestamp: at(0)
};
const complete = (
  actorId: string,
  taskId: string,
  hours: number,
  documents?: SubmittedDocument[]
): ChecklistEvent => ({
  type: 'COMPLETE_TASK',
  actorId,
  taskId,
  timestamp: at(hours),
  idempotencyKey: `${actorId}-${taskId}-${hours}`,
  ...(documents ? { documents } : {})
});
const act = (
  type: 'SKIP_TASK' | 'BLOCK_TASK' | 'UNBLOCK_TASK',
  actorId: string,
  taskId: string,
  hours: number
): ChecklistEvent =>
  ({
    type,
    actorId,
    taskId,
    timestamp: at(hours),
    idempotencyKey: `${type}-${actorId}-${taskId}-${hours}`,
    ...(type === 'UNBLOCK_TASK' ? {} : { reason: 'because' })
  }) as ChecklistEvent;

const run = (
  definition: ChecklistDefinition,
  events: ChecklistEvent[],
  initialState?: ChecklistState
): EvaluateChecklistResult =>
  evaluateChecklist({
    definition,
    events,
    roleAssignments,
    ...(initialState ? { initialState } : {})
  });
const status = (result: EvaluateChecklistResult, taskId: string) =>
  result.state.tasks.find((t) => t.taskId === taskId)?.status;
const codes = (result: EvaluateChecklistResult) => result.rejectedEvents.map((r) => r.code);
const effects = (result: EvaluateChecklistResult) =>
  result.state.outboxEffects.map((e) =>
    e.type === 'TASK_APPROVAL_EFFECT'
      ? `${e.taskId}/${e.effect.type}:${e.effect.recipientId}`
      : `${e.type}:${e.recipientId}`
  );

describe('parallel work and dependencies', () => {
  const definition = define([
    task('laptop'),
    task('payroll', { owner: { type: 'ROLE', role: 'PAYROLL' } }),
    task('orientation', {
      owner: { type: 'NEW_HIRE' },
      dependsOn: ['laptop', 'payroll']
    })
  ]);

  it('opens independent tasks together and notifies each owner, not the submitter', () => {
    const result = run(definition, [start]);
    expect(result.state.newHireId).toBe('newbie');
    expect(result.state.initiatorId).toBe('boss');
    expect(result.state.tasks.map((t) => t.status)).toEqual(['OPEN', 'OPEN', 'WAITING']);
    expect(effects(result)).toEqual([
      'NOTIFY_TASK_READY:it-1',
      'NOTIFY_TASK_READY:it-2',
      'NOTIFY_TASK_READY:pay-1'
    ]);
  });

  it('finishes in any order across saved state, notifying each step once', () => {
    const one = run(definition, [start]);
    const two = run(definition, [complete('pay-1', 'payroll', 1)], one.state);
    expect(status(two, 'orientation')).toBe('WAITING');
    expect(effects(two)).toEqual([]);

    const three = run(definition, [complete('it-2', 'laptop', 2)], two.state);
    expect(status(three, 'orientation')).toBe('OPEN');
    expect(effects(three)).toEqual(['NOTIFY_TASK_READY:newbie']);

    const four = run(definition, [complete('newbie', 'orientation', 3)], three.state);
    expect(four.state.status).toBe('COMPLETED');
    expect(four.state.completedAt).toBe(at(3));
    expect(effects(four)).toEqual(['NOTIFY_CHECKLIST_COMPLETED:boss']);
  });

  it('rejects early completion, non-owners and unknown tasks', () => {
    const result = run(definition, [
      start,
      complete('newbie', 'orientation', 1),
      complete('pay-1', 'laptop', 1),
      complete('hr-1', 'laptop', 1),
      complete('it-1', 'nope', 1)
    ]);
    expect(codes(result)).toEqual([
      'INVALID_TASK_STATUS',
      'UNAUTHORIZED_ACTOR',
      'UNAUTHORIZED_ACTOR',
      'UNKNOWN_TASK'
    ]);
  });

  it('skips a replayed completion', () => {
    const event = complete('it-1', 'laptop', 1);
    const result = run(definition, [start, event, event]);
    expect(result.rejectedEvents).toEqual([]);
    expect(result.auditTrail.at(-1)?.outcome).toBe('SKIPPED_IDEMPOTENT');
  });

  it('rejects backdated work but ignores a late tick', () => {
    const result = run(definition, [
      start,
      { type: 'TICK', asOfTimestamp: at(10) },
      complete('it-1', 'laptop', 5),
      { type: 'TICK', asOfTimestamp: at(4) }
    ]);
    expect(codes(result)).toEqual(['OUT_OF_ORDER_EVENT']);
    expect(result.auditTrail.at(-1)?.outcome).toBe('NOOP');
  });
});

describe('definition checks', () => {
  it.each([
    ['repeated ids', [task('a'), task('a')]],
    ['unknown dependency', [task('a', { dependsOn: ['z'] })]],
    ['self dependency', [task('a', { dependsOn: ['a'] })]],
    ['cycle', [task('a', { dependsOn: ['b'] }), task('b', { dependsOn: ['a'] })]],
    ['no tasks', []]
  ])('refuses %s', (_name, tasks) => {
    const result = run(define(tasks), [start]);
    expect(codes(result)).toEqual(['INVALID_CHECKLIST_DEFINITION']);
    expect(result.state.status).toBe('NOT_STARTED');
  });

  it('refuses saved state from a different set of tasks', () => {
    const saved = run(define([task('a')]), [start]).state;
    const result = run(define([task('a'), task('b')]), [complete('it-1', 'a', 1)], saved);
    expect(codes(result)).toEqual(['INVALID_CHECKLIST_DEFINITION']);
  });

  it('refuses an impossible start date', () => {
    const result = run(define([task('a')]), [{ ...start, startDate: '2026-02-30' } as ChecklistEvent]);
    expect(codes(result)).toEqual(['INVALID_START_DATE']);
  });
});

describe('optional, skipped and blocked tasks', () => {
  const definition = define([task('must'), task('swag', { required: false })]);

  it('completes without optional tasks, which can still be finished later', () => {
    const done = run(definition, [start, complete('it-1', 'must', 1)]);
    expect(done.state.status).toBe('COMPLETED');
    expect(status(done, 'swag')).toBe('OPEN');

    const later = run(definition, [complete('it-1', 'swag', 2)], done.state);
    expect(status(later, 'swag')).toBe('DONE');
    expect(later.state.completedAt).toBe(at(1));
    expect(effects(later)).toEqual([]);
  });

  it('lets owners skip optional tasks and only managers skip required ones', () => {
    const result = run(definition, [
      start,
      act('SKIP_TASK', 'it-1', 'swag', 1),
      act('SKIP_TASK', 'it-1', 'must', 1),
      act('SKIP_TASK', 'boss', 'must', 1),
      act('SKIP_TASK', 'hr-1', 'must', 2)
    ]);
    expect(codes(result)).toEqual(['UNAUTHORIZED_ACTOR', 'UNAUTHORIZED_ACTOR']);
    expect(result.state.status).toBe('COMPLETED');
  });

  it('finishes an all-optional checklist only when every task is settled', () => {
    const optional = define([task('a', { required: false })]);
    expect(run(optional, [start]).state.status).toBe('IN_PROGRESS');
    expect(run(optional, [start, complete('it-1', 'a', 1)]).state.status).toBe('COMPLETED');
  });

  it('blocks work until it is unblocked and tells the initiator why', () => {
    const blocked = run(definition, [
      start,
      act('BLOCK_TASK', 'it-1', 'must', 1),
      complete('it-1', 'must', 2)
    ]);
    expect(codes(blocked)).toEqual(['INVALID_TASK_STATUS']);
    expect(blocked.state.tasks[0]).toMatchObject({ status: 'BLOCKED', reason: 'because' });
    expect(effects(blocked)).toContain('NOTIFY_TASK_BLOCKED:boss');

    const resumed = run(
      definition,
      [act('UNBLOCK_TASK', 'hr-1', 'must', 3), complete('it-1', 'must', 4)],
      blocked.state
    );
    expect(resumed.state.status).toBe('COMPLETED');
  });
});

describe('due dates', () => {
  const definition = define([
    task('laptop', { dueOffsetDays: -3 }),
    task('review', { dueOffsetDays: 30, dependsOn: ['laptop'] }),
    task('anytime')
  ]);
  const tick = (asOfTimestamp: string): ChecklistEvent => ({ type: 'TICK', asOfTimestamp });

  it('derives due dates from the start date', () => {
    expect(run(definition, [start]).state.tasks.map((t) => t.dueDate)).toEqual([
      '2026-06-12',
      '2026-07-15',
      null
    ]);
  });

  it('reports each overdue task once, using the calendar date in the tick offset', () => {
    const saved = run(definition, [start]).state;
    // Still June 12 in Utah, although it is already June 13 in UTC.
    const sameDay = run(definition, [tick('2026-06-12T22:00:00-06:00')], saved);
    expect(effects(sameDay)).toEqual([]);

    const nextDay = run(definition, [tick('2026-06-13T00:01:00-06:00')], sameDay.state);
    expect(effects(nextDay)).toEqual(['NOTIFY_TASK_OVERDUE:it-1', 'NOTIFY_TASK_OVERDUE:it-2']);
    expect(effects(run(definition, [tick('2026-06-14T09:00:00-06:00')], nextDay.state))).toEqual([]);
  });

  it('moves unfinished due dates with the start date and only for permitted people', () => {
    const change = (actorId: string): ChecklistEvent => ({
      type: 'CHANGE_START_DATE',
      actorId,
      startDate: '2026-07-01',
      timestamp: at(1)
    });
    const result = run(definition, [change('hr-1')], run(definition, [start]).state);
    expect(result.state.tasks.map((t) => t.dueDate)).toEqual(['2026-06-28', '2026-07-31', null]);
    expect(effects(result)).toEqual([
      'NOTIFY_DUE_DATE_CHANGED:it-1',
      'NOTIFY_DUE_DATE_CHANGED:it-2'
    ]);
    expect(codes(run(definition, [start, change('newbie')]))).toEqual(['UNAUTHORIZED_ACTOR']);
  });
});

describe('documents and signatures', () => {
  const definition = define([
    task('i9', {
      requiredDocuments: [{ documentType: 'I-9', signatures: ['NEW_HIRE', 'TASK_OWNER'] }]
    })
  ]);
  const i9 = (signedBy?: string[]): SubmittedDocument => ({
    documentType: 'I-9',
    reference: 's3://hr/i9',
    ...(signedBy ? { signedBy } : {})
  });

  it('needs the document and every signature before the task can finish', () => {
    const result = run(definition, [
      start,
      complete('it-1', 'i9', 1),
      complete('it-1', 'i9', 2, [i9()]),
      complete('it-1', 'i9', 3, [i9(['newbie', 'it-2'])]),
      complete('it-1', 'i9', 4, [i9(['newbie', 'it-1'])])
    ]);
    expect(codes(result)).toEqual(Array(3).fill('MISSING_DOCUMENT'));
    expect(result.state.status).toBe('COMPLETED');
    expect(result.state.tasks[0]?.documents).toEqual([i9(['newbie', 'it-1'])]);
  });
});

describe('tasks that trigger approvals', () => {
  const definition = define([
    task('access', {
      approval: {
        workflowId: 'wf-access',
        name: 'Access approval',
        stages: [
          {
            stageId: 'sec',
            approverRole: 'SECURITY',
            approverIds: ['sec-1'],
            slaHours: 24,
            escalationStageId: 'ciso',
            allowDelegation: false
          },
          {
            stageId: 'ciso',
            approverRole: 'CISO',
            approverIds: ['ciso-1'],
            slaHours: 24,
            allowDelegation: false
          }
        ]
      }
    }),
    task('login', { dependsOn: ['access'] })
  ]);
  const decide = (
    type: 'APPROVE' | 'REJECT',
    actorId: string,
    stageId: string,
    hours: number
  ): ChecklistEvent => ({
    type: 'TASK_APPROVAL',
    taskId: 'access',
    approval: {
      type,
      actorId,
      stageId,
      timestamp: at(hours),
      idempotencyKey: `${type}-${actorId}-${hours}`,
      reason: 'too broad'
    } as never
  });

  it('holds dependents until the approval finishes', () => {
    const submitted = run(definition, [start, complete('it-1', 'access', 1)]);
    expect(submitted.state.tasks[0]).toMatchObject({
      status: 'AWAITING_APPROVAL',
      assigneeIds: ['sec-1']
    });
    expect(effects(submitted)).toContain('access/NOTIFY_APPROVER:sec-1');
    expect(submitted.state.tasks[0]?.approvals[0]?.outboxEffects).toEqual([]);

    const approved = run(
      definition,
      [decide('APPROVE', 'sec-1', 'sec', 2), decide('APPROVE', 'ciso-1', 'ciso', 3)],
      submitted.state
    );
    expect(status(approved, 'access')).toBe('DONE');
    expect(status(approved, 'login')).toBe('OPEN');
  });

  it('keeps the approval engine safeguards', () => {
    const result = run(definition, [
      start,
      decide('APPROVE', 'sec-1', 'sec', 0),
      complete('it-1', 'access', 1),
      decide('APPROVE', 'random', 'sec', 2),
      decide('APPROVE', 'it-1', 'sec', 2)
    ]);
    expect(codes(result)).toEqual([
      'INVALID_TASK_STATUS',
      'UNAUTHORIZED_APPROVER',
      'SELF_APPROVAL_FORBIDDEN'
    ]);
  });

  it('reopens a rejected task, keeps the record, and ignores replayed old decisions', () => {
    const early = decide('APPROVE', 'sec-1', 'sec', 2);
    const result = run(definition, [
      start,
      complete('it-1', 'access', 1),
      early,
      decide('REJECT', 'ciso-1', 'ciso', 3),
      complete('it-1', 'access', 4),
      early
    ]);
    expect(result.rejectedEvents).toEqual([]);
    const access = result.state.tasks[0];
    expect(access?.approvals.map((a) => a.status)).toEqual(['REJECTED', 'PENDING']);
    expect(access?.approvals[1]?.currentStageId).toBe('sec');
  });

  it('escalates a late approval on tick', () => {
    const result = run(definition, [
      start,
      complete('it-1', 'access', 1),
      { type: 'TICK', asOfTimestamp: at(26) }
    ]);
    expect(result.state.tasks[0]?.assigneeIds).toEqual(['ciso-1']);
    expect(effects(result)).toContain('access/NOTIFY_ESCALATION:ciso-1');
  });

  it('closes running approvals when the checklist is cancelled', () => {
    const saved = run(definition, [start, complete('it-1', 'access', 1)]).state;
    const cancel = (actorId: string): ChecklistEvent => ({
      type: 'CANCEL',
      actorId,
      timestamp: at(2),
      reason: 'Offer withdrawn'
    });
    expect(codes(run(definition, [cancel('newbie')], saved))).toEqual(['UNAUTHORIZED_ACTOR']);

    const result = run(definition, [cancel('hr-1'), complete('it-1', 'login', 3)], saved);
    expect(result.state.status).toBe('CANCELLED');
    expect(result.state.tasks[0]?.approvals[0]?.status).toBe('CANCELLED');
    expect(result.state.tasks[0]?.approvals[0]?.history.at(-1)?.actorId).toBe('hr-1');
    expect(effects(result)).toEqual([
      'access/NOTIFY_SUBMITTER:it-1',
      'NOTIFY_CHECKLIST_CANCELLED:boss',
      'NOTIFY_CHECKLIST_CANCELLED:sec-1'
    ]);
    expect(codes(result)).toEqual(['INVALID_CHECKLIST_STATUS']);
  });
});

describe('determinism', () => {
  it('gives the same result for the same input and never changes the input', () => {
    const definition = define([task('a'), task('b', { dependsOn: ['a'] })]);
    const saved = run(definition, [start]).state;
    const before = structuredClone(saved);
    const events = [complete('it-1', 'a', 1)];
    expect(run(definition, events, saved)).toEqual(run(definition, events, saved));
    expect(saved).toEqual(before);
  });
});
