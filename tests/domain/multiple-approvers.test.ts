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
    expect(first.auditTrail.at(-1)?.details).toContain('(1 of 2 approvals)');
    expect(
      EvaluateWorkflowRequestSchema.safeParse({ definition, initialState: first.state, events: [] })
        .success
    ).toBe(true);

    const second = run(definition, [approve('c', 4)], { initialState: first.state });
    expect(second.state.currentStageId).toBe('hr');
    expect(second.state.stageVotes).toEqual([]);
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
    expect(result.state.stageVotes).toEqual([]);
  });

  it('counts a person once, and skips a replayed approval', () => {
    const result = run(define(panel(2)), [submit, approve('a'), approve('a'), approve('a', 4)]);
    expect(codes(result)).toEqual(['ALREADY_DECIDED']);
    expect(result.auditTrail[2]?.outcome).toBe('SKIPPED_IDEMPOTENT');
    expect(result.state.status).toBe('PENDING');
  });
});

describe('delegates', () => {
  it('does not count an approver and their delegate as two', () => {
    const definition = define(panel(2));
    expect(codes(run(definition, [submit, delegate('a', 'd'), approve('d'), approve('a')]))).toEqual([
      'ALREADY_DECIDED'
    ]);
    expect(codes(run(definition, [submit, delegate('a', 'd'), approve('a'), approve('d')]))).toEqual([
      'ALREADY_DECIDED'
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
    expect(codes(result)).toEqual(['ALREADY_DECIDED']);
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
    expect(result.state.stageVotes).toEqual([]);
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
    expect(result.state.stageVotes).toEqual([]);
  });
});

describe('voting settings', () => {
  const reject = (actorId: string, hour = 3, stageId = 'panel'): WorkflowEvent => ({
    type: 'REJECT',
    actorId,
    stageId,
    timestamp: at(hour),
    idempotencyKey: `no-${actorId}-${stageId}-${hour}`,
    reason: 'no'
  });
  const counted = { rejection: 'COUNTED' } as const;

  describe('rejection: COUNTED', () => {
    it('rejects only once the required number is out of reach', () => {
      const definition = define(panel(2, { voting: counted }));
      const one = run(definition, [submit, reject('a')]);
      expect(one.state.status).toBe('PENDING');
      expect(one.state.assignedApproverIds).toEqual(['b', 'c']);
      expect(one.state.history.at(-1)).toMatchObject({ eventType: 'REJECT', reason: 'no' });

      const passed = [approve('b', 4), approve('c', 5)];
      expect(run(definition, passed, { initialState: one.state }).state.status).toBe('APPROVED');
      const failed = [approve('b', 4), reject('c', 5)];
      expect(run(definition, failed, { initialState: one.state }).state.status).toBe('REJECTED');
    });

    it('rejects at once when everyone is needed', () => {
      const definition = define(panel('ALL', { voting: counted }));
      expect(run(definition, [submit, approve('a'), reject('b')]).state.status).toBe('REJECTED');
    });

    it('applies to stages that need one approval', () => {
      const { requiredApprovals: _n, ...single } = panel(1, { voting: counted });
      expect(run(define(single), [submit, reject('a'), approve('b')]).state.status).toBe('APPROVED');
      expect(
        run(define(single), [submit, reject('a'), reject('b'), reject('c')]).state.status
      ).toBe('REJECTED');
    });

    it('gives an approver and their delegate one vote between them', () => {
      const result = run(define(panel(2, { voting: counted })), [
        submit,
        delegate('a', 'd'),
        reject('a'),
        approve('d'),
        approve('a', 4)
      ]);
      expect(codes(result)).toEqual(['ALREADY_DECIDED', 'ALREADY_DECIDED']);
      expect(result.state.status).toBe('PENDING');
    });
  });

  describe('submitterInAll', () => {
    const byA = { ...submit, actorId: 'a' } as WorkflowEvent;

    it('INCLUDED needs the submitter as well as everyone else', () => {
      const definition = define(
        panel('ALL', { approverIds: ['a', 'b'], voting: { submitterInAll: 'INCLUDED' } })
      );
      expect(run(definition, [byA, approve('b')]).state.status).toBe('PENDING');
      expect(run(definition, [byA, approve('b'), approve('a', 4)]).state.status).toBe('APPROVED');
    });

    it('INCLUDED never lets the submitter approve alone', () => {
      const voting = { submitterInAll: 'INCLUDED' } as const;
      expect(codes(run(define(panel('ALL', { approverIds: ['a'], voting })), [byA]))).toEqual([
        'INVALID_WORKFLOW_DEFINITION'
      ]);
      const { approverIds: _ids, ...byRole } = panel('ALL', { voting });
      const result = run(define(byRole), [byA, approve('a')], { roleAssignments: { PANEL: ['a'] } });
      expect(codes(result)).toEqual(['SELF_APPROVAL_FORBIDDEN']);
    });

    it('INCLUDED does not loosen stages that need a number of approvals', () => {
      const definition = define(panel(2, { voting: { submitterInAll: 'INCLUDED' } }));
      expect(codes(run(definition, [byA, approve('a')]))).toEqual(['SELF_APPROVAL_FORBIDDEN']);
    });

    it('EXCLUDED leaves the submitter out even when self-approval is allowed', () => {
      const definition = define(
        panel('ALL', {
          approverIds: ['a', 'b'],
          allowSelfApproval: true,
          voting: { submitterInAll: 'EXCLUDED' }
        })
      );
      expect(run(definition, [byA, approve('b')]).state.status).toBe('APPROVED');
    });
  });

  describe('onEscalation', () => {
    // The manager's stage escalates to the panel, which escalates to HR, so the request
    // comes back to the panel after HR has stood in for the manager.
    const comeBack = (voting?: StageDefinition['voting']) =>
      run(
        define(
          { ...hr, stageId: 'mgr', approverIds: ['m'], slaHours: 2, escalationStageId: 'panel' },
          panel(2, { escalationStageId: 'hr', ...(voting ? { voting } : {}) }),
          hr
        ),
        [
          submit,
          { type: 'TICK_SLA', asOfTimestamp: at(3) },
          approve('a', 4),
          { type: 'TICK_SLA', asOfTimestamp: at(9) },
          approve('h', 10, 'hr'),
          approve('b', 11)
        ]
      );

    it('KEEP_VOTES still counts them if the request returns to the stage', () => {
      const result = comeBack({ onEscalation: 'KEEP_VOTES' });
      expect(result.rejectedEvents).toEqual([]);
      expect(result.state.status).toBe('APPROVED');
      const asked = result.state.outboxEffects.filter(
        (e) => e.type === 'NOTIFY_APPROVER' && e.recipientId === 'a'
      );
      expect(asked).toHaveLength(1);
    });

    it('DROP_VOTES makes the stage start again', () => {
      expect(comeBack().state.status).toBe('PENDING');
    });

    it('KEEP_VOTES clears them once a stand-in settles the stage', () => {
      const definition = define(
        panel(2, { escalationStageId: 'hr', voting: { onEscalation: 'KEEP_VOTES' } }),
        hr,
        { ...hr, stageId: 'last' }
      );
      const events = [submit, approve('a'), { type: 'TICK_SLA', asOfTimestamp: at(7) } as const];
      const escalated = run(definition, events);
      expect(escalated.state.stageVotes).toHaveLength(1);
      const settled = run(definition, [approve('h', 8, 'hr')], { initialState: escalated.state });
      expect(settled.state.currentStageId).toBe('last');
      expect(settled.state.stageVotes).toEqual([]);
    });
  });

  it('uses votingDefaults for every stage unless the stage sets its own', () => {
    const definition: WorkflowDefinition = {
      ...define(panel(2), { ...panel(2), stageId: 'strict', voting: { rejection: 'FINAL' } }),
      votingDefaults: counted
    };
    const lenient = run(definition, [submit, reject('a'), approve('b'), approve('c')]);
    expect(lenient.state.currentStageId).toBe('strict');
    const strict = run(definition, [reject('a', 5, 'strict')], { initialState: lenient.state });
    expect(strict.state.status).toBe('REJECTED');
    expect(
      EvaluateWorkflowRequestSchema.safeParse({
        definition,
        initialState: run(definition, [submit, reject('a')]).state,
        events: []
      }).success
    ).toBe(true);
  });
});
