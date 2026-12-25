import { describe, expect, it } from 'vitest';
import {
  evaluateChecklist,
  evaluateWorkflow,
  type ChecklistDefinition,
  type ChecklistState,
  type ChecklistTaskDefinition,
  type StageDefinition,
  type WorkflowDefinition,
  type WorkflowState
} from '../../src/domain/index.js';
import {
  EvaluateChecklistRequestSchema,
  EvaluateWorkflowRequestSchema
} from '../../src/schemas/index.js';

// Monday.
const T0 = Date.parse('2026-06-01T00:00:00.000Z');
const at = (hours: number): string => new Date(T0 + hours * 3_600_000).toISOString();

const stage = (stageId: string, approverIds: string[], extra: Partial<StageDefinition> = {}) => ({
  stageId,
  approverRole: stageId,
  approverIds,
  slaHours: 24,
  allowDelegation: false,
  ...extra
});
const define = (extra: Partial<WorkflowDefinition> = {}): WorkflowDefinition => ({
  workflowId: 'w',
  name: 'w',
  stages: [stage('manager', ['m1', 'm2'], { escalationStageId: 'hr' }), stage('hr', ['h'])],
  reminderDefaults: { hoursBeforeDeadline: [12, 4] },
  ...extra
});
const submit = { type: 'SUBMIT', actorId: 'emp', timestamp: at(0) };
const tick = (hours: number) => ({ type: 'TICK_SLA', asOfTimestamp: at(hours) });
const approve = (actorId: string, stageId: string, hours: number) => ({
  type: 'APPROVE',
  actorId,
  stageId,
  timestamp: at(hours),
  idempotencyKey: `a-${hours}`
});
const sendBack = (hours: number) => ({
  type: 'REQUEST_CHANGES',
  actorId: 'm1',
  stageId: 'manager',
  timestamp: at(hours),
  idempotencyKey: `c-${hours}`,
  reason: 'wrong dates'
});
const resubmit = (hours: number) => ({
  type: 'RESUBMIT',
  actorId: 'emp',
  timestamp: at(hours),
  idempotencyKey: `r-${hours}`
});

/** Runs each event in its own call on saved state. Returns the reminders that each one sent. */
const run = (definition: WorkflowDefinition, events: object[]) => {
  let initialState: WorkflowState | undefined;
  const sent: string[][] = [];
  const effects: WorkflowState['outboxEffects'] = [];
  for (const event of events) {
    const input = EvaluateWorkflowRequestSchema.parse({
      definition,
      events: [event],
      ...(initialState ? { initialState } : {})
    });
    const { state, rejectedEvents } = evaluateWorkflow(
      input as Parameters<typeof evaluateWorkflow>[0]
    );
    expect(rejectedEvents).toEqual([]);
    const reminders = state.outboxEffects.filter((e) => e.type.startsWith('REMIND'));
    sent.push(reminders.map((e) => e.recipientId));
    effects.push(...reminders);
    initialState = JSON.parse(JSON.stringify(state)) as WorkflowState;
  }
  return { sent, effects };
};
const both = ['m1', 'm2'];

describe('reminding approvers', () => {
  it('sends each reminder once, across saved state', () => {
    const { sent, effects } = run(define(), [submit, ...[11, 12, 13, 19, 20, 21].map(tick)]);
    expect(sent).toEqual([[], [], both, [], [], both, []]);
    expect(effects[0]).toEqual({
      type: 'REMIND_APPROVER',
      recipientId: 'm1',
      stageId: 'manager',
      workflowId: 'w',
      hoursLeft: 12
    });
  });

  it('sends one reminder when a late check has passed several', () => {
    expect(run(define(), [submit, tick(21), tick(22)]).sent).toEqual([[], both, []]);
  });

  it('is off unless set, and a stage can turn it off or change it', () => {
    const sentWith = (definition: WorkflowDefinition) =>
      run(definition, [submit, tick(13)]).sent[1];
    const { reminderDefaults: _unused, ...plain } = define();
    expect(sentWith(plain)).toEqual([]);
    const withStage = (hoursBeforeDeadline: number[]) =>
      define({ stages: [stage('manager', both, { reminders: { hoursBeforeDeadline } })] });
    expect(sentWith(withStage([]))).toEqual([]);
    expect(sentWith(withStage([11]))).toEqual(both);
    // No reminder on arrival when the stage is shorter than the reminder time.
    expect(sentWith(withStage([24, 48]))).toEqual([]);
  });

  it('only reminds people who have not voted yet', () => {
    const definition = define({ stages: [stage('manager', both, { requiredApprovals: 2 })] });
    expect(run(definition, [submit, approve('m1', 'manager', 1), tick(12)]).sent[2]).toEqual([
      'm2'
    ]);
  });

  it('starts over for the next stage and after an escalation', () => {
    const next = run(define(), [submit, tick(12), approve('m1', 'manager', 13), tick(24), tick(25)]);
    expect(next.sent).toEqual([[], both, [], [], ['h']]);
    const escalated = run(define(), [submit, tick(20), tick(24), tick(35), tick(36)]);
    expect(escalated.sent).toEqual([[], both, [], [], ['h']]);
  });

  it('counts working hours when the deadline does', () => {
    const definition = define({
      calendar: { timeZone: 'UTC' },
      stages: [stage('manager', ['m1'], { slaHours: 8, reminders: { hoursBeforeDeadline: [2] } })]
    });
    // Submitted at midnight; 6 of 8 working hours have passed at 15:00.
    const { sent, effects } = run(definition, [submit, tick(14), tick(15)]);
    expect(sent).toEqual([[], [], ['m1']]);
    expect(effects[0]).toMatchObject({ hoursLeft: 2 });
  });
});

describe('reminding a submitter who was asked for changes', () => {
  const definition = define({ reminderDefaults: { changesEveryHours: 24 } });

  it('repeats until they resubmit, and starts over next time', () => {
    const { sent, effects } = run(definition, [
      submit,
      sendBack(1),
      tick(24),
      tick(25),
      tick(26),
      tick(75),
      resubmit(76),
      sendBack(77),
      tick(100),
      tick(101)
    ]);
    expect(sent).toEqual([[], [], [], ['emp'], [], ['emp'], [], [], [], ['emp']]);
    expect(effects[0]).toEqual({
      type: 'REMIND_SUBMITTER',
      recipientId: 'emp',
      stageId: 'manager',
      workflowId: 'w',
      hoursWaiting: 24,
      reason: 'wrong dates'
    });
  });

  it('is off unless set', () => {
    expect(run(define(), [submit, sendBack(1), tick(500)]).sent[2]).toEqual([]);
  });
});

describe('reminding task owners', () => {
  const task = (extra: Partial<ChecklistTaskDefinition> = {}): ChecklistTaskDefinition => ({
    taskId: 't',
    name: 't',
    owner: { type: 'ACTORS', actorIds: ['it'] },
    dueOffsetDays: 0,
    ...extra
  });
  const define = (
    tasks: ChecklistTaskDefinition[],
    extra: Partial<ChecklistDefinition> = {}
  ): ChecklistDefinition => ({
    checklistId: 'c',
    name: 'c',
    tasks,
    reminderDaysBefore: [3, 0],
    ...extra
  });
  // 2026-06-15 is a Monday.
  const start = {
    type: 'START',
    actorId: 'boss',
    newHireId: 'new',
    startDate: '2026-06-15',
    timestamp: at(0)
  };
  const day = (date: number) => ({ type: 'TICK', asOfTimestamp: at((date - 1) * 24 + 12) });
  const complete = (taskId: string, date: number) => ({
    type: 'COMPLETE_TASK',
    actorId: 'it',
    taskId,
    timestamp: at((date - 1) * 24 + 12),
    idempotencyKey: `${taskId}-${date}`
  });
  const run = (definition: ChecklistDefinition, events: object[]) => {
    let initialState: ChecklistState | undefined;
    return events.map((event) => {
      const input = EvaluateChecklistRequestSchema.parse({
        definition,
        events: [event],
        ...(initialState ? { initialState } : {})
      });
      const { state, rejectedEvents } = evaluateChecklist(
        input as Parameters<typeof evaluateChecklist>[0]
      );
      expect(rejectedEvents).toEqual([]);
      initialState = JSON.parse(JSON.stringify(state)) as ChecklistState;
      return state.outboxEffects.map((e) =>
        e.type === 'TASK_APPROVAL_EFFECT' ? e.effect.type : e.type
      );
    });
  };
  const remind = ['REMIND_TASK_OWNER'];

  it('sends each reminder once, then reports the task as overdue', () => {
    expect(run(define([task()]), [start, ...[11, 12, 13, 15, 15, 16].map(day)]).slice(1)).toEqual([
      [],
      remind,
      [],
      remind,
      [],
      ['NOTIFY_TASK_OVERDUE']
    ]);
  });

  it('counts working days with a calendar', () => {
    const definition = define([task()], { calendar: { timeZone: 'UTC' } });
    expect(run(definition, [start, day(9), day(10)]).slice(1)).toEqual([[], remind]);
  });

  it('is off unless set, and a task can turn it off', () => {
    const { reminderDaysBefore: _unused, ...plain } = define([task()]);
    expect(run(plain, [start, day(15)])[1]).toEqual([]);
    expect(run(define([task({ reminderDaysBefore: [] })]), [start, day(15)])[1]).toEqual([]);
  });

  it('does not repeat a due date that the owner has only just been told', () => {
    const definition = define([task({ taskId: 'first' }), task({ dependsOn: ['first'] })]);
    const sent = run(definition, [start, complete('first', 13), day(13), day(14), day(15)]);
    expect(sent.slice(1)).toEqual([['NOTIFY_TASK_READY'], [], [], remind]);
  });

  it('reminds again for a later due date', () => {
    const move = {
      type: 'CHANGE_START_DATE',
      actorId: 'boss',
      startDate: '2026-06-22',
      timestamp: at(12 * 24)
    };
    const sent = run(define([task()]), [start, day(12), move, day(15), day(19)]);
    expect(sent.slice(1)).toEqual([remind, ['NOTIFY_DUE_DATE_CHANGED'], [], remind]);
  });

  it('passes on reminders from task approvals, and records them', () => {
    const approval: WorkflowDefinition = {
      workflowId: 'w',
      name: 'w',
      stages: [stage('manager', ['m1'])],
      reminderDefaults: { hoursBeforeDeadline: [12] }
    };
    const definition = define([task({ approval })], { reminderDaysBefore: [] });
    const result = evaluateChecklist({
      definition,
      events: [start, complete('t', 2), { type: 'TICK', asOfTimestamp: at(48) }] as never
    });
    expect(result.state.outboxEffects.at(-1)).toMatchObject({
      type: 'TASK_APPROVAL_EFFECT',
      effect: { type: 'REMIND_APPROVER', recipientId: 'm1' }
    });
    expect(result.state.history.at(-1)?.details).toContain('reminder about the approval');
  });
});
