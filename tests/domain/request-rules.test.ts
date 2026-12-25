import { describe, expect, it } from 'vitest';
import {
  evaluateChecklist,
  evaluateWorkflow,
  type FieldDefinition,
  type RequestData,
  type StageCondition,
  type StageDefinition,
  type WorkflowDefinition,
  type WorkflowEvent
} from '../../src/domain/index.js';

const at = (hour: number): string => `2026-06-01T${String(hour).padStart(2, '0')}:00:00.000Z`;

const stage = (
  stageId: string,
  when?: StageCondition,
  extra: Partial<StageDefinition> = {}
): StageDefinition => ({
  stageId,
  approverRole: stageId,
  approverIds: [`${stageId}-1`],
  slaHours: 2,
  allowDelegation: false,
  ...(when ? { when } : {}),
  ...extra
});

const fields: FieldDefinition[] = [
  { name: 'raisePercent', type: 'number', required: true },
  { name: 'leaveType', type: 'string', allowedValues: ['PAID', 'UNPAID'] },
  { name: 'effective', type: 'date' },
  { name: 'relocation', type: 'boolean' }
];
const define = (
  stages: StageDefinition[],
  extra: Partial<WorkflowDefinition> = {}
): WorkflowDefinition => ({ workflowId: 'raise', name: 'Raise', fields, stages, ...extra });

const submit = (data?: RequestData): WorkflowEvent => ({
  type: 'SUBMIT',
  actorId: 'emp',
  timestamp: at(9),
  ...(data ? { data } : {})
});
const approve = (stageId: string, hour: number): WorkflowEvent => ({
  type: 'APPROVE',
  actorId: `${stageId}-1`,
  stageId,
  timestamp: at(hour),
  idempotencyKey: `${stageId}-${hour}`
});
const code = (definition: WorkflowDefinition, data?: RequestData) =>
  evaluateWorkflow({ definition, events: [submit(data)] }).rejectedEvents[0]?.code;

const overTen: StageCondition = { all: [{ field: 'raisePercent', op: 'gt', value: 10 }] };
const raise = define([stage('mgr'), stage('vp', overTen), stage('hr')]);

describe('conditional stages', () => {
  it('asks the VP only when the raise is over 10%', () => {
    const small = evaluateWorkflow({
      definition: raise,
      events: [submit({ raisePercent: 10 }), approve('mgr', 10)]
    });
    expect(small.state.currentStageId).toBe('hr');
    expect(small.state.skippedStageIds).toEqual(['vp']);
    expect(small.auditTrail[0]?.details).toContain('not needed for this request: vp');

    const large = evaluateWorkflow({
      definition: raise,
      events: [submit({ raisePercent: 10.5 }), approve('mgr', 10)]
    });
    expect(large.state.currentStageId).toBe('vp');
    expect(large.state.skippedStageIds).toEqual([]);
  });

  it('keeps the data and the decision across saved state', () => {
    const saved = evaluateWorkflow({ definition: raise, events: [submit({ raisePercent: 5 })] });
    expect(saved.state.requestData).toEqual({ raisePercent: 5 });
    const done = evaluateWorkflow({
      definition: raise,
      initialState: saved.state,
      events: [approve('mgr', 10), approve('hr', 11)]
    });
    expect(done.state.status).toBe('APPROVED');
    expect(done.state.requestData).toEqual({ raisePercent: 5 });
  });

  it('can skip the first and last stages', () => {
    const definition = define([stage('vp', overTen), stage('mgr'), stage('cfo', overTen)]);
    const result = evaluateWorkflow({
      definition,
      events: [submit({ raisePercent: 1 }), approve('mgr', 10)]
    });
    expect(result.rejectedEvents).toEqual([]);
    expect(result.state.status).toBe('APPROVED');
  });

  it('refuses a request that no stage applies to instead of approving it', () => {
    expect(code(define([stage('vp', overTen)]), { raisePercent: 1 })).toBe('NO_APPLICABLE_STAGE');
  });

  it('can still escalate to a stage the data did not call for', () => {
    const definition = define([
      stage('mgr', undefined, { escalationStageId: 'vp' }),
      stage('vp', overTen),
      stage('hr')
    ]);
    const result = evaluateWorkflow({
      definition,
      events: [
        submit({ raisePercent: 1 }),
        { type: 'TICK_SLA', asOfTimestamp: at(12) },
        approve('vp', 13)
      ]
    });
    expect(result.state.currentStageId).toBe('hr');
  });

  it('still requires every stage for state saved before rules existed', () => {
    const { requestData: _d, skippedStageIds: _s, ...legacy } = evaluateWorkflow({
      definition: raise,
      events: [submit({ raisePercent: 1 })]
    }).state;
    const result = evaluateWorkflow({
      definition: raise,
      initialState: legacy,
      events: [approve('mgr', 10)]
    });
    expect(result.state.currentStageId).toBe('vp');
  });
});

describe('rule evaluation', () => {
  const needed = (when: StageCondition, data: RequestData): boolean => {
    const result = evaluateWorkflow({
      definition: define([stage('mgr'), stage('x', when)]),
      events: [submit({ raisePercent: 10, ...data })]
    });
    expect(result.rejectedEvents).toEqual([]);
    return !result.state.skippedStageIds?.includes('x');
  };

  it.each([
    ['eq', 10, true],
    ['ne', 10, false],
    ['gt', 10, false],
    ['gte', 10, true],
    ['lt', 10, false],
    ['lte', 10, true],
    ['in', [5, 10], true],
    ['in', [5], false]
  ] as const)('%s %j', (op, value, expected) => {
    const comparison = { field: 'raisePercent', op, value: value as number };
    expect(needed({ all: [comparison] }, {})).toBe(expected);
  });

  it('compares dates, booleans and strings', () => {
    const late: StageCondition = { all: [{ field: 'effective', op: 'gte', value: '2026-10-01' }] };
    expect(needed(late, { effective: '2026-09-30' })).toBe(false);
    expect(needed(late, { effective: '2026-10-01' })).toBe(true);
    const moving: StageCondition = { all: [{ field: 'relocation', op: 'eq', value: true }] };
    expect(needed(moving, { relocation: false })).toBe(false);
    const unpaid: StageCondition = { all: [{ field: 'leaveType', op: 'in', value: ['UNPAID'] }] };
    expect(needed(unpaid, { leaveType: 'PAID' })).toBe(false);
  });

  const high = { field: 'raisePercent', op: 'gt', value: 10 } as const;
  const some = { field: 'raisePercent', op: 'gt', value: 5 } as const;
  const missing = { field: 'relocation', op: 'eq', value: true } as const;

  it('combines rules with all and any', () => {
    expect(needed({ all: [high, some] }, {})).toBe(false);
    expect(needed({ any: [high, some] }, {})).toBe(true);
    expect(needed({ any: [high, high] }, {})).toBe(false);
  });

  it('keeps the stage when missing data leaves the answer open', () => {
    expect(needed({ all: [missing] }, {})).toBe(true);
    expect(needed({ any: [high, missing] }, {})).toBe(true);
    // Another rule already settles this one, whatever the missing value is.
    expect(needed({ all: [high, missing] }, {})).toBe(false);
  });
});

describe('request data checks', () => {
  it.each<[string, RequestData | undefined]>([
    ['missing required field', undefined],
    ['wrong type', { raisePercent: '12' }],
    ['not a number', { raisePercent: Number.NaN }],
    ['undeclared field', { raisePercent: 1, raisePercnt: 12 }],
    ['value outside allowedValues', { raisePercent: 1, leaveType: 'UNPIAD' }],
    ['impossible date', { raisePercent: 1, effective: '2026-02-30' }]
  ])('refuses %s', (_name, data) => {
    expect(code(raise, data)).toBe('INVALID_REQUEST_DATA');
  });

  it('refuses data when the definition declares no fields', () => {
    const plain: WorkflowDefinition = { workflowId: 'w', name: 'w', stages: [stage('mgr')] };
    expect(code(plain, { any: 1 })).toBe('INVALID_REQUEST_DATA');
    expect(code(plain)).toBeUndefined();
  });
});

describe('definition checks', () => {
  const rule = (field: string, op: string, value: unknown): WorkflowDefinition =>
    define([stage('mgr', { all: [{ field, op, value }] } as StageCondition)]);

  it.each<[string, WorkflowDefinition]>([
    ['a rule on an undeclared field', rule('salary', 'gt', 1)],
    ['ordering text', rule('leaveType', 'gt', 'PAID')],
    ['a value of the wrong type', rule('raisePercent', 'gt', '10')],
    ['a value that is not allowed', rule('leaveType', 'eq', 'UNPIAD')],
    ['an impossible date', rule('effective', 'eq', '2026-02-30')],
    ['a list without in', rule('raisePercent', 'eq', [1])],
    ['in without a list', rule('raisePercent', 'in', 1)],
    ['an empty list', rule('raisePercent', 'in', [])],
    ['a condition with no rules', define([stage('mgr', { any: [] })])],
    ['repeated fields', define([stage('mgr')], { fields: [fields[0]!, fields[0]!] })],
    [
      'allowedValues on a number',
      define([stage('mgr')], { fields: [{ name: 'n', type: 'number', allowedValues: ['1'] }] })
    ]
  ])('refuses %s', (_name, definition) => {
    expect(code(definition, { raisePercent: 1 })).toBe('INVALID_WORKFLOW_DEFINITION');
  });
});

describe('onboarding task approvals', () => {
  const definition = {
    checklistId: 'c',
    name: 'c',
    tasks: [
      {
        taskId: 'bonus',
        name: 'Signing bonus',
        owner: { type: 'ACTORS' as const, actorIds: ['rec'] },
        approval: raise
      },
      { taskId: 'desk', name: 'Desk', owner: { type: 'ACTORS' as const, actorIds: ['rec'] } }
    ]
  };
  const run = (taskId: string, approvalData?: RequestData) =>
    evaluateChecklist({
      definition,
      events: [
        {
          type: 'START',
          actorId: 'boss',
          newHireId: 'new',
          startDate: '2026-06-15',
          timestamp: at(8)
        },
        {
          type: 'COMPLETE_TASK',
          actorId: 'rec',
          taskId,
          timestamp: at(9),
          idempotencyKey: 'k',
          ...(approvalData ? { approvalData } : {})
        }
      ]
    });

  it('passes approvalData to the approval rules', () => {
    const result = run('bonus', { raisePercent: 3 });
    expect(result.rejectedEvents).toEqual([]);
    expect(result.state.tasks[0]?.approvals[0]?.skippedStageIds).toEqual(['vp']);
  });

  it('leaves the task open when the data is missing or has nowhere to go', () => {
    const missing = run('bonus');
    expect(missing.rejectedEvents[0]?.code).toBe('INVALID_REQUEST_DATA');
    expect(missing.state.tasks[0]).toMatchObject({ status: 'OPEN', approvals: [] });
    expect(run('desk', { raisePercent: 3 }).rejectedEvents[0]?.code).toBe('INVALID_REQUEST_DATA');
  });
});
