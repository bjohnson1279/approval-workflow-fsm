import { describe, expect, it } from 'vitest';
import {
  evaluateWorkflow,
  type StageDefinition,
  type WorkflowDefinition,
  type WorkflowEvent
} from '../../src/domain/index.js';
import { EvaluateWorkflowRequestSchema } from '../../src/schemas/index.js';

const T0 = Date.parse('2026-06-01T09:00:00.000Z');
const at = (hours: number): string => new Date(T0 + hours * 3_600_000).toISOString();

const stage = (
  stageId: string,
  approverIds?: string[],
  extra: Partial<StageDefinition> = {}
): StageDefinition => ({
  stageId,
  approverRole: stageId.toUpperCase(),
  ...(approverIds ? { approverIds } : {}),
  slaHours: 24,
  allowDelegation: true,
  ...extra
});

const define = (
  stages: StageDefinition[],
  extra: Partial<WorkflowDefinition> = {}
): WorkflowDefinition => ({ workflowId: 'wf', name: 'Workflow', stages, ...extra });

const submit: WorkflowEvent = { type: 'SUBMIT', actorId: 'emp', timestamp: at(0) };
const approve = (actorId: string, stageId: string, hours: number): WorkflowEvent => ({
  type: 'APPROVE',
  actorId,
  stageId,
  timestamp: at(hours),
  idempotencyKey: `${actorId}-${stageId}-${hours}`
});
const cancel = (actorId: string, hours: number): WorkflowEvent => ({
  type: 'CANCEL',
  actorId,
  timestamp: at(hours)
});
const tick = (hours: number): WorkflowEvent => ({ type: 'TICK_SLA', asOfTimestamp: at(hours) });
const codes = (result: ReturnType<typeof evaluateWorkflow>): string[] =>
  result.rejectedEvents.map((r) => r.code);

describe('role enforcement', () => {
  const definition = define([stage('hr')]);

  it('rejects approval, rejection and delegation when nobody is known to hold the role', () => {
    const result = evaluateWorkflow({
      definition,
      events: [
        submit,
        approve('random', 'hr', 1),
        {
          type: 'REJECT',
          actorId: 'random',
          stageId: 'hr',
          timestamp: at(1),
          idempotencyKey: 'r',
          reason: 'no'
        },
        {
          type: 'DELEGATE',
          fromActorId: 'random',
          toActorId: 'other',
          stageId: 'hr',
          timestamp: at(1),
          expiresAt: at(5)
        }
      ]
    });
    expect(codes(result)).toEqual(Array(3).fill('UNAUTHORIZED_APPROVER'));
    expect(result.state.status).toBe('PENDING');
  });

  it('notifies and accepts only members of the role', () => {
    const roleAssignments = { HR: ['h1', 'h2'] };
    const result = evaluateWorkflow({
      definition,
      roleAssignments,
      events: [submit, approve('random', 'hr', 1), approve('h2', 'hr', 2)]
    });
    expect(codes(result)).toEqual(['UNAUTHORIZED_APPROVER']);
    expect(result.state.status).toBe('APPROVED');
    expect(
      result.state.outboxEffects
        .filter((e) => e.type === 'NOTIFY_APPROVER')
        .map((e) => e.recipientId)
    ).toEqual(['h1', 'h2']);
  });

  it('forwards role members through out-of-office rules', () => {
    const result = evaluateWorkflow({
      definition,
      roleAssignments: { HR: ['h1'] },
      delegations: [{ fromActorId: 'h1', toActorId: 'cover', startAt: at(-1), endAt: at(9) }],
      events: [submit, approve('cover', 'hr', 1)]
    });
    expect(result.rejectedEvents).toEqual([]);
    expect(result.state.status).toBe('APPROVED');
  });

  it('lets explicit approverIds take precedence over the role', () => {
    const result = evaluateWorkflow({
      definition: define([stage('hr', ['named'])]),
      roleAssignments: { HR: ['h1'] },
      events: [submit, approve('h1', 'hr', 1)]
    });
    expect(codes(result)).toEqual(['UNAUTHORIZED_APPROVER']);
  });

  it('does not resolve roles from inherited object properties', () => {
    const result = evaluateWorkflow({
      definition: define([stage('hr', undefined, { approverRole: 'constructor' })]),
      roleAssignments: {},
      events: [submit, approve('random', 'hr', 1)]
    });
    expect(codes(result)).toEqual(['UNAUTHORIZED_APPROVER']);
  });
});

describe('cancel authorization', () => {
  const definition = define([stage('hr', ['h'])], { cancellerRoles: ['HR_ADMIN'] });
  const roleAssignments = { HR_ADMIN: ['admin'] };

  it('rejects anyone who is neither the submitter nor in a canceller role', () => {
    const result = evaluateWorkflow({
      definition,
      roleAssignments,
      events: [submit, cancel('random', 1), cancel('h', 2)]
    });
    expect(codes(result)).toEqual(['UNAUTHORIZED_CANCELLER', 'UNAUTHORIZED_CANCELLER']);
    expect(result.state.status).toBe('PENDING');
  });

  it.each(['emp', 'admin'])('allows %s', (actorId) => {
    const result = evaluateWorkflow({
      definition,
      roleAssignments,
      events: [submit, cancel(actorId, 1)]
    });
    expect(result.state.status).toBe('CANCELLED');
  });
});

describe('escalation keeps every stage', () => {
  const definition = define([
    stage('mgr', ['m'], { escalationStageId: 'hr' }),
    stage('comp', ['c']),
    stage('hr', ['h'])
  ]);

  it('returns to the stage that escalation jumped over', () => {
    const escalated = evaluateWorkflow({
      definition,
      events: [submit, tick(25), approve('h', 'hr', 26)]
    });
    expect(escalated.state.status).toBe('PENDING');
    expect(escalated.state.currentStageId).toBe('comp');

    // Progress survives a round trip through saved state, and HR is not asked twice.
    const done = evaluateWorkflow({
      definition,
      initialState: escalated.state,
      events: [approve('c', 'comp', 27)]
    });
    expect(done.state.status).toBe('APPROVED');
  });

  it('does not repeat an earlier stage after a backward escalation', () => {
    const result = evaluateWorkflow({
      definition: define([stage('mgr', ['m']), stage('hr', ['h'], { escalationStageId: 'mgr' })]),
      events: [submit, approve('m', 'mgr', 1), tick(30), approve('m', 'mgr', 31)]
    });
    expect(result.state.status).toBe('APPROVED');
  });

  it('still asks a stage that only stood in for another and then timed out', () => {
    const result = evaluateWorkflow({
      definition: define([
        stage('mgr', ['m'], { escalationStageId: 'head' }),
        stage('head', ['d'], { escalationStageId: 'mgr' })
      ]),
      events: [submit, tick(25), tick(50), approve('m', 'mgr', 51)]
    });
    expect(result.state.currentStageId).toBe('head');
  });

  it('refuses to start a workflow with duplicate stage ids', () => {
    const result = evaluateWorkflow({
      definition: define([stage('mgr', ['m']), stage('mgr', ['z'])]),
      events: [submit]
    });
    expect(codes(result)).toEqual(['INVALID_WORKFLOW_DEFINITION']);
    expect(result.state.status).toBe('DRAFT');
  });
});

describe('event order', () => {
  const definition = define([stage('mgr', ['m'])]);
  const delegate: WorkflowEvent = {
    type: 'DELEGATE',
    fromActorId: 'm',
    toActorId: 'd',
    stageId: 'mgr',
    timestamp: at(1),
    expiresAt: at(2)
  };

  it('rejects a backdated approval from an expired delegate, including across calls', () => {
    const saved = evaluateWorkflow({ definition, events: [submit, delegate, tick(10)] });
    expect(saved.state.lastEventAt).toBe(at(10));

    const result = evaluateWorkflow({
      definition,
      initialState: saved.state,
      events: [approve('d', 'mgr', 1.5)]
    });
    expect(codes(result)).toEqual(['OUT_OF_ORDER_EVENT']);
    expect(result.state.status).toBe('PENDING');
  });

  it('falls back to history for state saved before lastEventAt existed', () => {
    const { lastEventAt: _omitted, ...legacy } = evaluateWorkflow({
      definition,
      events: [submit, delegate]
    }).state;
    const result = evaluateWorkflow({
      definition,
      initialState: legacy,
      events: [approve('m', 'mgr', 0.5)]
    });
    expect(codes(result)).toEqual(['OUT_OF_ORDER_EVENT']);
  });

  it('accepts equal timestamps and is not advanced by rejected events', () => {
    const result = evaluateWorkflow({
      definition,
      events: [submit, approve('random', 'mgr', 999), approve('m', 'mgr', 0)]
    });
    expect(codes(result)).toEqual(['UNAUTHORIZED_APPROVER']);
    expect(result.state.status).toBe('APPROVED');
  });

  it('still skips a replayed approval rather than reporting it as out of order', () => {
    const twoStage = define([stage('mgr', ['m']), stage('hr', ['h'])]);
    const first = evaluateWorkflow({
      definition: twoStage,
      events: [submit, approve('m', 'mgr', 1), tick(5)]
    });
    const replay = evaluateWorkflow({
      definition: twoStage,
      initialState: first.state,
      events: [approve('m', 'mgr', 1)]
    });
    expect(replay.rejectedEvents).toEqual([]);
    expect(replay.auditTrail[0]?.outcome).toBe('SKIPPED_IDEMPOTENT');
  });

  it('ignores a late-arriving SLA tick', () => {
    const result = evaluateWorkflow({
      definition: define([stage('mgr', ['m'], { escalationStageId: 'hr' }), stage('hr', ['h'])]),
      events: [submit, { ...delegate, timestamp: at(30), expiresAt: at(40) }, tick(26)]
    });
    expect(result.auditTrail.at(-1)?.outcome).toBe('NOOP');
    expect(result.state.currentStageId).toBe('mgr');
  });
});

describe('outbox effects', () => {
  it('returns only the effects produced by the current evaluation', () => {
    const definition = define([stage('mgr', ['m']), stage('hr', ['h'])]);
    const first = evaluateWorkflow({ definition, events: [submit] });
    const second = evaluateWorkflow({
      definition,
      initialState: first.state,
      events: [approve('m', 'mgr', 1)]
    });
    expect(second.state.outboxEffects.map((e) => e.recipientId)).toEqual(['h']);

    const third = evaluateWorkflow({ definition, initialState: second.state, events: [] });
    expect(third.state.outboxEffects).toEqual([]);
  });
});

describe('request schema', () => {
  it('accepts role inputs and state returned by the engine', () => {
    const definition = define([stage('hr')], { cancellerRoles: ['HR_ADMIN'] });
    const roleAssignments = { HR: ['h'], HR_ADMIN: ['admin'] };
    const { state } = evaluateWorkflow({ definition, roleAssignments, events: [submit] });
    const parsed = EvaluateWorkflowRequestSchema.safeParse({
      definition,
      roleAssignments,
      initialState: state,
      events: []
    });
    expect(parsed.success).toBe(true);
  });
});
