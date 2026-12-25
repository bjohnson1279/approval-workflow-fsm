import { describe, expect, it } from 'vitest';
import {
  evaluateChecklist,
  evaluateWorkflow,
  type ChecklistDefinition,
  type ChecklistTaskDefinition,
  type StageDefinition,
  type WorkCalendar,
  type WorkflowDefinition
} from '../../src/domain/index.js';
import { addWorkDays, createWorkTimeCounter } from '../../src/domain/calendar.js';
import {
  EvaluateChecklistRequestSchema,
  EvaluateWorkflowRequestSchema
} from '../../src/schemas/index.js';

const denver: WorkCalendar = { timeZone: 'America/Denver' };
const hoursBetween = (calendar: WorkCalendar, from: string, to: string): number =>
  createWorkTimeCounter(calendar)(Date.parse(from), Date.parse(to)) / 3_600_000;

describe('counting working hours', () => {
  // 2026-06-05 is a Friday. Denver is UTC-6 in June.
  it.each([
    ['inside one day', '2026-06-05T10:00:00-06:00', '2026-06-05T12:30:00-06:00', 2.5],
    ['before opening to after closing', '2026-06-05T05:00:00-06:00', '2026-06-05T22:00:00-06:00', 8],
    ['over a weekend', '2026-06-05T16:00:00-06:00', '2026-06-08T10:00:00-06:00', 2],
    ['only on a weekend', '2026-06-06T08:00:00-06:00', '2026-06-07T20:00:00-06:00', 0],
    ['from timestamps in another offset', '2026-06-05T22:00:00Z', '2026-06-08T16:00:00Z', 2],
    ['when the end is before the start', '2026-06-05T12:00:00Z', '2026-06-04T12:00:00Z', 0]
  ])('%s', (_name, from, to, expected) => {
    expect(hoursBetween(denver, from, to)).toBe(expected);
  });

  it('skips holidays', () => {
    const calendar = { ...denver, holidays: ['2026-06-08'] };
    expect(
      hoursBetween(calendar, '2026-06-05T16:00:00-06:00', '2026-06-09T10:00:00-06:00')
    ).toBe(2);
  });

  it('follows clock changes', () => {
    // Clocks go forward on Sunday 2026-03-08 and back on Sunday 2026-11-01.
    expect(hoursBetween(denver, '2026-03-06T16:00:00-07:00', '2026-03-09T10:00:00-06:00')).toBe(2);
    expect(hoursBetween(denver, '2026-10-30T16:00:00-06:00', '2026-11-02T10:00:00-07:00')).toBe(2);
    const everyHour: WorkCalendar = {
      ...denver,
      workDays: ['SUN'],
      hours: { start: '00:00', end: '24:00' }
    };
    expect(hoursBetween(everyHour, '2026-03-07T00:00:00Z', '2026-03-10T00:00:00Z')).toBe(23);
    expect(hoursBetween(everyHour, '2026-10-31T00:00:00Z', '2026-11-03T00:00:00Z')).toBe(25);
  });

  it('works far from UTC and with other working weeks', () => {
    const auckland: WorkCalendar = { timeZone: 'Pacific/Auckland' };
    // Monday 09:00 in Auckland is still Sunday in UTC.
    expect(hoursBetween(auckland, '2026-06-07T21:00:00Z', '2026-06-08T05:00:00Z')).toBe(8);
    const riyadh: WorkCalendar = {
      timeZone: 'Asia/Riyadh',
      workDays: ['SUN', 'MON', 'TUE', 'WED', 'THU']
    };
    expect(hoursBetween(riyadh, '2026-06-05T00:00:00Z', '2026-06-08T00:00:00Z')).toBe(8);
  });

  it('stays bounded for absurd ranges', () => {
    expect(hoursBetween(denver, '1970-01-01T00:00:00Z', '9999-01-01T00:00:00Z')).toBeGreaterThan(
      5 * 250 * 8
    );
  });
});

describe('adding working days', () => {
  const calendar = { ...denver, holidays: ['2026-06-19'] };
  it.each([
    ['2026-06-15', 0, '2026-06-15'],
    ['2026-06-13', 0, '2026-06-15'],
    ['2026-06-15', 4, '2026-06-22'],
    ['2026-06-15', -1, '2026-06-12'],
    ['2026-06-13', 1, '2026-06-15'],
    ['2026-06-13', -1, '2026-06-12'],
    ['2026-06-22', -1, '2026-06-18']
  ])('%s plus %i is %s', (date, offset, expected) => {
    expect(addWorkDays(calendar, date, offset)).toBe(expected);
  });
});

const stage = (extra: Partial<StageDefinition> = {}): StageDefinition => ({
  stageId: 'manager',
  approverRole: 'MGR',
  approverIds: ['m'],
  slaHours: 8,
  escalationStageId: 'hr',
  allowDelegation: false,
  ...extra
});
const hr: StageDefinition = {
  stageId: 'hr',
  approverRole: 'HR',
  approverIds: ['h'],
  slaHours: 8,
  allowDelegation: false
};
const define = (
  extra: Partial<WorkflowDefinition> = {},
  first: StageDefinition = stage()
): WorkflowDefinition => ({ workflowId: 'w', name: 'w', stages: [first, hr], ...extra });

/** Submits on Friday at 16:00 in Denver, then checks the SLA. */
const check = (definition: WorkflowDefinition, asOfTimestamp: string) => {
  const input = EvaluateWorkflowRequestSchema.parse({
    definition,
    events: [
      { type: 'SUBMIT', actorId: 'emp', timestamp: '2026-06-05T16:00:00-06:00' },
      { type: 'TICK_SLA', asOfTimestamp }
    ]
  });
  return evaluateWorkflow(input as Parameters<typeof evaluateWorkflow>[0]);
};

describe('approval deadlines', () => {
  const lateFriday = '2026-06-06T00:00:00-06:00';
  const mondayAt = (time: string) => `2026-06-08T${time}:00-06:00`;

  it('counts every hour without a calendar', () => {
    expect(check(define(), lateFriday).state.currentStageId).toBe('hr');
  });

  it('counts working hours with one, to the minute', () => {
    const definition = define({ calendar: denver });
    expect(check(definition, lateFriday).state.currentStageId).toBe('manager');
    expect(check(definition, mondayAt('15:59')).state.currentStageId).toBe('manager');
    const late = check(definition, mondayAt('16:00'));
    expect(late.state.currentStageId).toBe('hr');
    expect(late.state.outboxEffects).toContainEqual(
      expect.objectContaining({ type: 'NOTIFY_ESCALATION', elapsedHours: 8 })
    );
    expect(late.state.history.at(-1)?.reason).toContain('8.00h of working time');
  });

  it('lets a stage count every hour anyway', () => {
    const definition = define({ calendar: denver }, stage({ slaClock: 'ELAPSED' }));
    expect(check(definition, lateFriday).state.currentStageId).toBe('hr');
  });

  it('refuses calendars that cannot work', () => {
    const bad: WorkflowDefinition[] = [
      define({ calendar: { timeZone: 'Mars/Olympus' } }),
      define({ calendar: { ...denver, hours: { start: '17:00', end: '09:00' } } }),
      define({}, stage({ slaClock: 'WORKING' }))
    ];
    for (const definition of bad) {
      const { state, rejectedEvents } = check(definition, lateFriday);
      expect(state.status).toBe('DRAFT');
      expect(rejectedEvents[0]?.code).toBe('INVALID_WORKFLOW_DEFINITION');
    }
  });

  it('rejects an SLA check, without throwing, if the calendar broke after submission', () => {
    const { state } = check(define({ calendar: denver }), lateFriday);
    const result = evaluateWorkflow({
      definition: define({ calendar: { timeZone: 'Mars/Olympus' } }),
      initialState: state,
      events: [{ type: 'TICK_SLA', asOfTimestamp: mondayAt('16:00') }]
    });
    expect(result.rejectedEvents[0]?.code).toBe('INVALID_WORKFLOW_DEFINITION');
    expect(result.state.currentStageId).toBe('manager');
  });
});

describe('onboarding with a calendar', () => {
  const task = (extra: Partial<ChecklistTaskDefinition>): ChecklistTaskDefinition => ({
    taskId: 't',
    name: 't',
    owner: { type: 'ACTORS', actorIds: ['it'] },
    ...extra
  });
  const run = (definition: ChecklistDefinition, events: unknown[]) => {
    const input = EvaluateChecklistRequestSchema.parse({ definition, events });
    return evaluateChecklist(input as Parameters<typeof evaluateChecklist>[0]);
  };
  const checklist = (tasks: ChecklistTaskDefinition[], calendar?: WorkCalendar) => ({
    checklistId: 'c',
    name: 'c',
    tasks,
    ...(calendar ? { calendar } : {})
  });
  const start = {
    type: 'START',
    actorId: 'boss',
    newHireId: 'new',
    startDate: '2026-06-05',
    timestamp: '2026-06-01T10:00:00-06:00'
  };

  it('counts working days by default, and calendar days where a task asks', () => {
    const tasks = [
      task({ taskId: 'a', dueOffsetDays: 1 }),
      task({ taskId: 'b', dueOffsetDays: 1, dueDayType: 'CALENDAR' })
    ];
    const dueDates = (calendar?: WorkCalendar) =>
      run(checklist(tasks, calendar), [start]).state.tasks.map((t) => t.dueDate);
    expect(dueDates(denver)).toEqual(['2026-06-08', '2026-06-06']);
    expect(dueDates()).toEqual(['2026-06-06', '2026-06-06']);
  });

  it('moves due dates by working days when the start date changes', () => {
    const { state } = run(checklist([task({ dueOffsetDays: 1 })], denver), [
      start,
      {
        type: 'CHANGE_START_DATE',
        actorId: 'boss',
        startDate: '2026-06-12',
        timestamp: '2026-06-02T10:00:00-06:00'
      }
    ]);
    expect(state.tasks[0]?.dueDate).toBe('2026-06-15');
  });

  it('judges overdue tasks by the date in the office', () => {
    const definition = checklist([task({ dueOffsetDays: 0 })], denver);
    const overdue = (asOfTimestamp: string) =>
      run(definition, [start, { type: 'TICK', asOfTimestamp }]).state.tasks[0]?.overdueNotifiedFor;
    // Already Saturday in UTC, still Friday evening in Denver.
    expect(overdue('2026-06-06T02:00:00Z')).toBeNull();
    expect(overdue('2026-06-06T07:00:00Z')).toBe('2026-06-05');
  });

  it('shares its calendar with task approvals that have none', () => {
    const finish = {
      type: 'COMPLETE_TASK',
      actorId: 'it',
      taskId: 't',
      timestamp: '2026-06-05T16:00:00-06:00',
      idempotencyKey: 'k'
    };
    const tick = { type: 'TICK', asOfTimestamp: '2026-06-06T10:00:00-06:00' };
    const stageAfter = (approval: WorkflowDefinition) =>
      run(checklist([task({ approval })], denver), [start, finish, tick]).state.tasks[0]
        ?.approvals[0]?.currentStageId;
    expect(stageAfter(define())).toBe('manager');
    const everyHour: WorkCalendar = {
      timeZone: 'UTC',
      workDays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'],
      hours: { start: '00:00', end: '24:00' }
    };
    expect(stageAfter(define({ calendar: everyHour }))).toBe('hr');
  });

  it('refuses a broken calendar or working days without one', () => {
    for (const definition of [
      checklist([task({})], { timeZone: 'Mars/Olympus' }),
      checklist([task({ dueOffsetDays: 1, dueDayType: 'WORKING' })])
    ]) {
      expect(run(definition, [start]).rejectedEvents[0]?.code).toBe('INVALID_CHECKLIST_DEFINITION');
    }
  });
});
