import { describe, expect, it } from 'vitest';
import {
  evaluateChecklist,
  evaluateWorkflow,
  type ChecklistEvent,
  type RequestData,
  type StageDefinition,
  type WorkflowDefinition,
  type WorkflowEvent,
  type WorkflowState
} from '../../src/domain/index.js';
import {
  EvaluateChecklistRequestSchema,
  EvaluateWorkflowRequestSchema
} from '../../src/schemas/index.js';

const at = (hour: number): string => `2026-06-01T${String(hour).padStart(2, '0')}:00:00.000Z`;
const stage = (
  stageId: string,
  approverIds: string[],
  extra: Partial<StageDefinition> = {}
): StageDefinition => ({
  stageId,
  approverRole: stageId.toUpperCase(),
  approverIds,
  slaHours: 5,
  allowDelegation: false,
  ...extra
});
const manager = stage('manager', ['m']);
const hr = stage('hr', ['h', 'h2']);
const define = (
  stages: StageDefinition[],
  extra: Partial<WorkflowDefinition> = {}
): WorkflowDefinition => ({ workflowId: 'w', name: 'w', stages, ...extra });

const submit = (data?: RequestData): WorkflowEvent => ({
  type: 'SUBMIT',
  actorId: 'emp',
  timestamp: at(1),
  ...(data ? { data } : {})
});
const approve = (actorId: string, stageId: string, hour: number): WorkflowEvent => ({
  type: 'APPROVE',
  actorId,
  stageId,
  timestamp: at(hour),
  idempotencyKey: `a-${actorId}-${hour}`
});
const sendBack = (actorId: string, stageId: string, hour: number) => ({
  type: 'REQUEST_CHANGES' as const,
  actorId,
  stageId,
  timestamp: at(hour),
  idempotencyKey: `c-${hour}`,
  reason: 'wrong dates'
});
const resubmit = (hour: number, data?: RequestData, actorId = 'emp') => ({
  type: 'RESUBMIT' as const,
  actorId,
  timestamp: at(hour),
  idempotencyKey: `r-${hour}`,
  ...(data ? { data } : {})
});

/** Runs each event in its own call, passing the state through the API schema as a caller would. */
const run = (definition: WorkflowDefinition, events: WorkflowEvent[]) => {
  let initialState: WorkflowState | undefined;
  let result!: ReturnType<typeof evaluateWorkflow>;
  const codes: string[] = [];
  for (const event of events) {
    const input = EvaluateWorkflowRequestSchema.parse({
      definition,
      events: [event],
      ...(initialState ? { initialState } : {})
    });
    result = evaluateWorkflow(input as Parameters<typeof evaluateWorkflow>[0]);
    codes.push(...result.rejectedEvents.map((r) => r.code));
    initialState = JSON.parse(JSON.stringify(result.state)) as WorkflowState;
  }
  return { state: result.state, result, codes };
};

describe('sending a request back for changes', () => {
  const definition = define([manager, hr]);

  it('hands the request to the submitter and tells them why', () => {
    const { state } = run(definition, [submit(), sendBack('m', 'manager', 2)]);
    expect(state).toMatchObject({
      status: 'CHANGES_REQUESTED',
      currentStageId: null,
      stageEnteredAt: null,
      assignedApproverIds: []
    });
    expect(state.outboxEffects).toEqual([
      {
        type: 'NOTIFY_CHANGES_REQUESTED',
        recipientId: 'emp',
        stageId: 'manager',
        workflowId: 'w',
        reason: 'wrong dates'
      }
    ]);
  });

  it('needs every approval again by default', () => {
    const { state, codes } = run(definition, [
      submit(),
      approve('m', 'manager', 2),
      sendBack('h', 'hr', 3),
      resubmit(4),
      approve('m', 'manager', 5)
    ]);
    expect(codes).toEqual([]);
    expect(state).toMatchObject({ status: 'PENDING', currentStageId: 'hr' });
  });

  it('is one decision even on a stage that needs several, and clears its votes', () => {
    const panel = define([stage('panel', ['a', 'b', 'c'], { requiredApprovals: 2 })]);
    const { state } = run(panel, [
      submit(),
      approve('a', 'panel', 2),
      sendBack('b', 'panel', 3),
      resubmit(4),
      approve('b', 'panel', 5)
    ]);
    expect(state.status).toBe('PENDING');
    expect(state.stageVotes).toHaveLength(1);
  });

  it('pauses the SLA and restarts it on resubmission', () => {
    const escalating = define([{ ...manager, escalationStageId: 'hr' }, hr]);
    const events = [submit(), sendBack('m', 'manager', 2)];
    const tick = (hour: number): WorkflowEvent => ({ type: 'TICK_SLA', asOfTimestamp: at(hour) });
    expect(run(escalating, [...events, tick(20)]).state.status).toBe('CHANGES_REQUESTED');
    const back = [...events, resubmit(12)];
    expect(run(escalating, [...back, tick(16)]).state.currentStageId).toBe('manager');
    expect(run(escalating, [...back, tick(17)]).state.currentStageId).toBe('hr');
  });

  it('refuses the wrong people, stages and statuses', () => {
    const cases: Array<[WorkflowEvent[], string]> = [
      [[submit(), sendBack('stranger', 'manager', 2)], 'UNAUTHORIZED_APPROVER'],
      [[submit(), sendBack('h', 'hr', 2)], 'STAGE_MISMATCH'],
      [[submit(), resubmit(2)], 'INVALID_TRANSITION'],
      [[submit(), sendBack('m', 'manager', 2), resubmit(3, undefined, 'm')], 'NOT_SUBMITTER'],
      [
        [submit(), sendBack('m', 'manager', 2), approve('m', 'manager', 3)],
        'INVALID_TRANSITION'
      ]
    ];
    for (const [events, code] of cases) expect(run(definition, events).codes).toEqual([code]);

    const own = define([stage('manager', ['emp', 'm'])]);
    expect(run(own, [submit(), sendBack('emp', 'manager', 2)]).codes).toEqual([
      'SELF_APPROVAL_FORBIDDEN'
    ]);
  });

  it('lets the submitter cancel instead', () => {
    const { state } = run(definition, [
      submit(),
      sendBack('m', 'manager', 2),
      { type: 'CANCEL', actorId: 'emp', timestamp: at(3) }
    ]);
    expect(state.status).toBe('CANCELLED');
  });

  it('ignores a repeated resubmission after the request was sent back again', () => {
    const { state } = run(definition, [
      submit(),
      sendBack('m', 'manager', 2),
      resubmit(3),
      sendBack('m', 'manager', 4),
      resubmit(3)
    ]);
    expect(state.status).toBe('CHANGES_REQUESTED');
  });
});

describe('changed request data', () => {
  const long = { all: [{ field: 'days', op: 'gt' as const, value: 5 }] };
  const definition = define([manager, { ...hr, when: long }], {
    fields: [{ name: 'days', type: 'number' }]
  });
  const events = [submit({ days: 10 }), sendBack('m', 'manager', 2)];

  it('reruns the rules and keeps the old values on record', () => {
    const { state } = run(definition, [...events, resubmit(3, { days: 2 })]);
    expect(state).toMatchObject({ requestData: { days: 2 }, skippedStageIds: ['hr'] });
    expect(state.history.at(-1)).toMatchObject({ restarted: true, previousData: { days: 10 } });
  });

  it('keeps the data when none is sent', () => {
    const { state } = run(definition, [...events, resubmit(3)]);
    expect(state.requestData).toEqual({ days: 10 });
    expect(state.history.at(-1)).not.toHaveProperty('previousData');
  });

  it('stays with the submitter when the new data is refused', () => {
    const { state, codes } = run(definition, [...events, resubmit(3, { days: 'two' })]);
    expect(codes).toEqual(['INVALID_REQUEST_DATA']);
    expect(state).toMatchObject({ status: 'CHANGES_REQUESTED', requestData: { days: 10 } });

    const onlyLong = define([{ ...hr, when: long }], { fields: [{ name: 'days', type: 'number' }] });
    expect(
      run(onlyLong, [submit({ days: 10 }), sendBack('h', 'hr', 2), resubmit(3, { days: 1 })]).codes
    ).toEqual(['NO_APPLICABLE_STAGE']);
  });
});

describe('change settings', () => {
  it('can turn sending back off, with a stage overriding the definition', () => {
    const definition = define([manager, { ...hr, changes: { allowed: true } }], {
      changeDefaults: { allowed: false }
    });
    const refused = run(definition, [submit(), sendBack('m', 'manager', 2)]);
    expect(refused.codes).toEqual(['CHANGES_NOT_ALLOWED']);
    expect(refused.state.status).toBe('PENDING');
    expect(
      run(definition, [submit(), approve('m', 'manager', 2), sendBack('h', 'hr', 3)]).state.status
    ).toBe('CHANGES_REQUESTED');
  });

  it('RESUME keeps finished stages and continues where approval is still needed', () => {
    const definition = define([manager, hr], { changeDefaults: { onResubmit: 'RESUME' } });
    const events = [
      submit(),
      approve('m', 'manager', 2),
      sendBack('h', 'hr', 3),
      resubmit(4)
    ];
    const resumed = run(definition, events);
    expect(resumed.state.currentStageId).toBe('hr');
    expect(resumed.state.history.at(-1)?.restarted).toBe(false);
    expect(run(definition, [...events, approve('h', 'hr', 5)]).state.status).toBe('APPROVED');
  });

  it('RESUME does not count a stage that only escalated', () => {
    const definition = define([{ ...manager, escalationStageId: 'hr' }, hr], {
      changeDefaults: { onResubmit: 'RESUME' }
    });
    const { state } = run(definition, [
      submit(),
      { type: 'TICK_SLA', asOfTimestamp: at(7) },
      sendBack('h', 'hr', 8),
      resubmit(9),
      approve('m', 'manager', 10)
    ]);
    expect(state).toMatchObject({ status: 'PENDING', currentStageId: 'hr' });
  });

  it('RESUME restarts rather than approving changes that nobody reviewed', () => {
    const definition = define(
      [manager, { ...hr, when: { all: [{ field: 'days', op: 'gt', value: 5 }] } }],
      { fields: [{ name: 'days', type: 'number' }], changeDefaults: { onResubmit: 'RESUME' } }
    );
    const { state } = run(definition, [
      submit({ days: 10 }),
      approve('m', 'manager', 2),
      sendBack('h', 'hr', 3),
      resubmit(4, { days: 1 })
    ]);
    expect(state).toMatchObject({ status: 'PENDING', currentStageId: 'manager' });
    expect(state.history.at(-1)?.restarted).toBe(true);
  });
});

describe('approvals inside a checklist', () => {
  const definition = {
    checklistId: 'onboard',
    name: 'Onboarding',
    managerRoles: ['HR'],
    tasks: [
      {
        taskId: 'access',
        name: 'access',
        owner: { type: 'ROLE' as const, role: 'IT' },
        approval: define([manager])
      }
    ]
  };
  const evaluate = (events: ChecklistEvent[]) => {
    const input = { definition, events, roleAssignments: { IT: ['it'], HR: ['hr'] } };
    expect(EvaluateChecklistRequestSchema.safeParse(input).success).toBe(true);
    const result = evaluateChecklist(input);
    expect(result.rejectedEvents).toEqual([]);
    return result.state;
  };
  const nested = (approval: ReturnType<typeof sendBack> | ReturnType<typeof resubmit>) =>
    ({ type: 'TASK_APPROVAL', taskId: 'access', approval }) as const;
  const sentBack: ChecklistEvent[] = [
    { type: 'START', actorId: 'hr', newHireId: 'new', startDate: '2026-06-15', timestamp: at(0) },
    {
      type: 'COMPLETE_TASK',
      actorId: 'it',
      taskId: 'access',
      timestamp: at(1),
      idempotencyKey: 'done'
    },
    nested(sendBack('m', 'manager', 2))
  ];

  it('waits on the submitter, then on the approver again', () => {
    expect(evaluate(sentBack).tasks[0]).toMatchObject({
      status: 'AWAITING_APPROVAL',
      assigneeIds: ['it']
    });
    expect(evaluate([...sentBack, nested(resubmit(3, undefined, 'it'))]).tasks[0]).toMatchObject({
      status: 'AWAITING_APPROVAL',
      assigneeIds: ['m']
    });
  });

  it('closes a sent-back approval when the checklist is cancelled', () => {
    const state = evaluate([...sentBack, { type: 'CANCEL', actorId: 'hr', timestamp: at(3) }]);
    expect(state.status).toBe('CANCELLED');
    expect(state.tasks[0]?.approvals.at(-1)?.status).toBe('CANCELLED');
    // The person who had to resubmit hears that they no longer have to.
    expect(state.outboxEffects).toContainEqual({
      type: 'NOTIFY_CHECKLIST_CANCELLED',
      recipientId: 'it',
      checklistId: 'onboard'
    });
  });
});
