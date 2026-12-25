import { describe, expect, it } from 'vitest';
import {
  evaluateWorkflow,
  type EvaluateWorkflowInput,
  type StageDefinition,
  type WorkflowDefinition,
  type WorkflowEvent
} from '../../src/domain/index.js';
import { EvaluateWorkflowRequestSchema } from '../../src/schemas/index.js';

const at = (hour: number): string => `2026-06-01T${String(hour).padStart(2, '0')}:00:00.000Z`;
const panel = (
  requiredApprovals: number | 'ALL',
  extra: Partial<StageDefinition> = {}
): StageDefinition => ({
  stageId: 'panel',
  approverRole: 'PANEL',
  approverIds: ['a', 'b', 'c'],
  slaHours: 5,
  allowDelegation: true,
  requiredApprovals,
  ...extra
});
const hr: StageDefinition = {
  stageId: 'hr',
  approverRole: 'HR',
  approverIds: ['h'],
  slaHours: 24,
  allowDelegation: false
};
const define = (...stages: StageDefinition[]): WorkflowDefinition => ({
  workflowId: 'w',
  name: 'w',
  stages
});
const submit: WorkflowEvent = { type: 'SUBMIT', actorId: 'emp', timestamp: at(1) };
const approve = (actorId: string, hour = 3, stageId = 'panel'): WorkflowEvent => ({
  type: 'APPROVE',
  actorId,
  stageId,
  timestamp: at(hour),
  idempotencyKey: `${actorId}-${stageId}-${hour}`
});
const delegate = (fromActorId: string, toActorId: string, hour = 2, until = 20): WorkflowEvent => ({
  type: 'DELEGATE',
  fromActorId,
  toActorId,
  stageId: 'panel',
  timestamp: at(hour),
  expiresAt: at(until)
});
const run = (
  definition: WorkflowDefinition,
  events: WorkflowEvent[],
  extra: Partial<EvaluateWorkflowInput> = {}
) => evaluateWorkflow({ definition, events, ...extra });
const codes = (result: ReturnType<typeof run>) => result.rejectedEvents.map((r) => r.code);

describe('stages that need several approvers', () => {
  it('waits for the required number, across saved state, without notifying anyone twice', () => {
    const definition = define(panel(2), hr);
    const first = run(definition, [submit, approve('b')]);
    expect(first.state.currentStageId).toBe('panel');
    expect(first.state.assignedApproverIds).toEqual(['a', 'c']);
    expect(first.auditTrail.at(-1)?.details).toContain('(1 of 2)');
    expect(
      EvaluateWorkflowRequestSchema.safeParse({ definition, initialState: first.state, events: [] })
        .success
    ).toBe(true);

    const second = run(definition, [approve('c', 4)], { initialState: first.state });
    expect(second.state.currentStageId).toBe('hr');
    expect(second.state.stageApprovals).toEqual([]);
    expect(second.state.outboxEffects.map((e) => e.recipientId)).toEqual(['h']);

    const done = run(definition, [approve('h', 5, 'hr')], { initialState: second.state });
    expect(done.state.status).toBe('APPROVED');
  });

  it('needs every approver with ALL', () => {
    const definition = define(panel('ALL'));
    expect(run(definition, [submit, approve('a'), approve('b')]).state.status).toBe('PENDING');
    expect(run(definition, [submit, approve('a'), approve('b'), approve('c')]).state.status).toBe(
      'APPROVED'
    );
  });

  it('lets one rejection end the request', () => {
    const result = run(define(panel('ALL')), [
      submit,
      approve('a'),
      {
        type: 'REJECT',
        actorId: 'b',
        stageId: 'panel',
        timestamp: at(4),
        idempotencyKey: 'r',
        reason: 'no'
      }
    ]);
    expect(result.state.status).toBe('REJECTED');
    expect(result.state.stageApprovals).toEqual([]);
  });

  it('counts a person once, and skips a replayed approval', () => {
    const result = run(define(panel(2)), [submit, approve('a'), approve('a'), approve('a', 4)]);
    expect(codes(result)).toEqual(['ALREADY_APPROVED']);
    expect(result.auditTrail[2]?.outcome).toBe('SKIPPED_IDEMPOTENT');
    expect(result.state.status).toBe('PENDING');
  });
});

describe('delegates', () => {
  it('does not count an approver and their delegate as two', () => {
    const definition = define(panel(2));
    expect(codes(run(definition, [submit, delegate('a', 'd'), approve('d'), approve('a')]))).toEqual([
      'ALREADY_APPROVED'
    ]);
    expect(codes(run(definition, [submit, delegate('a', 'd'), approve('a'), approve('d')]))).toEqual([
      'ALREADY_APPROVED'
    ]);
  });

  it('does not count two people in one delegation chain as two', () => {
    const result = run(define(panel(2)), [
      submit,
      delegate('a', 'd', 2, 3),
      delegate('d', 'e', 3),
      approve('a', 4),
      // The first link has expired by now, but it was active when d passed it on.
      approve('e', 5)
    ]);
    expect(codes(result)).toEqual(['ALREADY_APPROVED']);
  });

  it('counts someone covering for two approvers once, in whichever place is free', () => {
    const delegations = ['a', 'b'].map((fromActorId) => ({
      fromActorId,
      toActorId: 'd',
      startAt: at(0),
      endAt: at(20)
    }));
    const definition = define(panel(2));
    const alone = run(definition, [submit, approve('d'), approve('d', 4)], { delegations });
    expect(alone.state.status).toBe('PENDING');

    for (const other of ['a', 'b']) {
      const both = run(definition, [submit, approve('d'), approve(other, 4)], { delegations });
      expect(both.rejectedEvents).toEqual([]);
      expect(both.state.status).toBe('APPROVED');
    }
  });
});

describe('a submitter who is also an approver', () => {
  const byA: WorkflowEvent = { ...submit, actorId: 'a' } as WorkflowEvent;

  it('is left out of ALL, along with their delegate', () => {
    const result = run(define(panel('ALL', { approverIds: ['a', 'b'] })), [
      byA,
      delegate('a', 'd'),
      approve('d')
    ]);
    expect(codes(result)).toEqual(['UNAUTHORIZED_APPROVER']);
    expect(
      run(define(panel('ALL', { approverIds: ['a', 'b'] })), [byA, approve('b')]).state.status
    ).toBe('APPROVED');
  });

  it('is included when self-approval is allowed', () => {
    const definition = define(panel('ALL', { approverIds: ['a', 'b'], allowSelfApproval: true }));
    expect(run(definition, [byA, approve('b')]).state.status).toBe('PENDING');
  });

  it('makes a fixed list too short to ever finish, so submission is refused', () => {
    const definition = define(panel(2, { approverIds: ['a', 'b'] }));
    expect(codes(run(definition, [byA]))).toEqual(['INVALID_WORKFLOW_DEFINITION']);
    expect(codes(run(definition, [submit]))).toEqual([]);
  });

  it('refuses a list with fewer different people than required', () => {
    const definition = define(panel(2, { approverIds: ['b', 'b'] }));
    expect(codes(run(definition, [submit]))).toEqual(['INVALID_WORKFLOW_DEFINITION']);
  });
});

describe('roles and escalation', () => {
  const { approverIds: _ids, ...byRole } = panel('ALL');

  it('follows role membership as people join and leave', () => {
    const definition = define(byRole);
    const saved = run(definition, [submit, approve('a')], {
      roleAssignments: { PANEL: ['a', 'b'] }
    }).state;

    const joined = run(definition, [approve('b', 4)], {
      initialState: saved,
      roleAssignments: { PANEL: ['a', 'b', 'c'] }
    });
    expect(joined.state.status).toBe('PENDING');

    // With b gone, a is the only approver left and can confirm to finish the stage.
    const left = run(definition, [approve('a', 4)], {
      initialState: saved,
      roleAssignments: { PANEL: ['a'] }
    });
    expect(left.state.status).toBe('APPROVED');
  });

  it('keeps later stages intact after partial approvals', () => {
    const result = run(define(panel(2), hr), [
      submit,
      approve('a'),
      approve('b', 4),
      approve('h', 5, 'hr')
    ]);
    expect(result.state.status).toBe('APPROVED');
  });

  it('drops partial approvals when the stage escalates', () => {
    const definition = define(panel(2, { escalationStageId: 'hr' }), hr);
    const result = run(definition, [
      submit,
      approve('a'),
      { type: 'TICK_SLA', asOfTimestamp: at(7) },
      approve('h', 8, 'hr')
    ]);
    expect(result.state.stageApprovals).toEqual([]);
    expect(result.state.status).toBe('APPROVED');
  });

  it('still asks a partly approved stage that escalation passed through', () => {
    const definition = define(
      { ...hr, stageId: 'mgr', approverIds: ['m'], slaHours: 2, escalationStageId: 'panel' },
      panel(2, { escalationStageId: 'hr' }),
      hr
    );
    const result = run(definition, [
      submit,
      { type: 'TICK_SLA', asOfTimestamp: at(3) },
      approve('a', 4),
      { type: 'TICK_SLA', asOfTimestamp: at(9) },
      approve('h', 10, 'hr')
    ]);
    expect(result.state.currentStageId).toBe('panel');
    expect(result.state.stageApprovals).toEqual([]);
  });
});
