import { describe, expect, it } from 'vitest';
import {
  evaluateWorkflow,
  type DelegationRule,
  type WorkflowDefinition,
  type WorkflowEvent
} from '../../src/domain/index.js';

const threeStageTimeOffDefinition: WorkflowDefinition = {
  workflowId: 'wf-time-off-v1',
  name: 'Standard Time-Off Approval',
  stages: [
    {
      stageId: 'stage-manager',
      name: 'Direct Manager Review',
      approverRole: 'MANAGER',
      approverIds: ['mgr-1'],
      slaHours: 24,
      escalationStageId: 'stage-dept-head',
      allowDelegation: true
    },
    {
      stageId: 'stage-dept-head',
      name: 'Department Head Review',
      approverRole: 'DEPT_HEAD',
      approverIds: ['head-1'],
      slaHours: 48,
      escalationStageId: 'stage-hr',
      allowDelegation: true
    },
    {
      stageId: 'stage-hr',
      name: 'HR Final Sign-off',
      approverRole: 'HR',
      approverIds: ['hr-1'],
      slaHours: 72,
      allowDelegation: false
    }
  ],
  terminalStates: ['APPROVED', 'REJECTED', 'CANCELLED']
};

describe('approval-workflow-fsm domain engine', () => {
  it('1. Linear multi-stage happy path: DRAFT -> SUBMIT -> MANAGER -> DEPT_HEAD -> HR -> APPROVED with handoff outboxEffects', () => {
    const events: WorkflowEvent[] = [
      {
        type: 'SUBMIT',
        actorId: 'emp-1',
        timestamp: '2026-06-01T09:00:00.000Z'
      },
      {
        type: 'APPROVE',
        actorId: 'mgr-1',
        stageId: 'stage-manager',
        timestamp: '2026-06-01T11:00:00.000Z',
        idempotencyKey: 'approve-mgr-1',
        comment: 'Looks good'
      },
      {
        type: 'APPROVE',
        actorId: 'head-1',
        stageId: 'stage-dept-head',
        timestamp: '2026-06-01T14:00:00.000Z',
        idempotencyKey: 'approve-head-1'
      },
      {
        type: 'APPROVE',
        actorId: 'hr-1',
        stageId: 'stage-hr',
        timestamp: '2026-06-01T16:00:00.000Z',
        idempotencyKey: 'approve-hr-1',
        comment: 'PTO balance verified'
      }
    ];

    const result = evaluateWorkflow({
      definition: threeStageTimeOffDefinition,
      events
    });

    expect(result.rejectedEvents).toEqual([]);
    expect(result.state.status).toBe('APPROVED');
    expect(result.state.currentStageId).toBeNull();
    expect(result.state.assignedApproverIds).toEqual([]);
    expect(result.state.processedEventKeys).toEqual([
      'approve-mgr-1',
      'approve-head-1',
      'approve-hr-1'
    ]);
    expect(result.state.history).toHaveLength(4);
    expect(result.state.history.every((h) => h.escalated === false)).toBe(true);
    expect(result.state.outboxEffects).toEqual([
      {
        type: 'NOTIFY_APPROVER',
        recipientId: 'mgr-1',
        stageId: 'stage-manager',
        workflowId: 'wf-time-off-v1'
      },
      {
        type: 'NOTIFY_APPROVER',
        recipientId: 'head-1',
        stageId: 'stage-dept-head',
        workflowId: 'wf-time-off-v1'
      },
      {
        type: 'NOTIFY_APPROVER',
        recipientId: 'hr-1',
        stageId: 'stage-hr',
        workflowId: 'wf-time-off-v1'
      },
      {
        type: 'NOTIFY_SUBMITTER',
        recipientId: 'emp-1',
        status: 'APPROVED',
        workflowId: 'wf-time-off-v1',
        reason: 'PTO balance verified'
      }
    ]);
    expect(result.auditTrail).toHaveLength(4);
    expect(result.auditTrail.every((a) => a.outcome === 'APPLIED')).toBe(true);
  });

  it('2. Idempotent replay: duplicate APPROVE with identical idempotencyKey advances once and emits only one notification effect', () => {
    const duplicateApprove: WorkflowEvent = {
      type: 'APPROVE',
      actorId: 'mgr-1',
      stageId: 'stage-manager',
      timestamp: '2026-06-01T10:00:00.000Z',
      idempotencyKey: 'idem-key-001'
    };

    const result = evaluateWorkflow({
      definition: threeStageTimeOffDefinition,
      events: [
        { type: 'SUBMIT', actorId: 'emp-1', timestamp: '2026-06-01T09:00:00.000Z' },
        duplicateApprove,
        duplicateApprove
      ]
    });

    expect(result.rejectedEvents).toEqual([]);
    expect(result.state.status).toBe('PENDING');
    expect(result.state.currentStageId).toBe('stage-dept-head');
    expect(result.state.processedEventKeys).toEqual(['idem-key-001']);
    expect(result.state.outboxEffects).toEqual([
      {
        type: 'NOTIFY_APPROVER',
        recipientId: 'mgr-1',
        stageId: 'stage-manager',
        workflowId: 'wf-time-off-v1'
      },
      {
        type: 'NOTIFY_APPROVER',
        recipientId: 'head-1',
        stageId: 'stage-dept-head',
        workflowId: 'wf-time-off-v1'
      }
    ]);
    expect(result.auditTrail[2]?.outcome).toBe('SKIPPED_IDEMPOTENT');
  });

  it('3a. Out-of-office delegation: active DelegationRule transparently forwards assignment and authorizes delegate to approve', () => {
    const delegations: DelegationRule[] = [
      {
        fromActorId: 'mgr-1',
        toActorId: 'mgr-backup',
        startAt: '2026-06-01T00:00:00.000Z',
        endAt: '2026-06-05T23:59:59.000Z'
      }
    ];

    const result = evaluateWorkflow({
      definition: threeStageTimeOffDefinition,
      delegations,
      events: [
        { type: 'SUBMIT', actorId: 'emp-1', timestamp: '2026-06-02T09:00:00.000Z' },
        {
          type: 'APPROVE',
          actorId: 'mgr-backup',
          stageId: 'stage-manager',
          timestamp: '2026-06-02T12:00:00.000Z',
          idempotencyKey: 'delegate-approve-1'
        }
      ]
    });

    expect(result.rejectedEvents).toEqual([]);
    expect(result.state.status).toBe('PENDING');
    expect(result.state.currentStageId).toBe('stage-dept-head');
    expect(result.state.outboxEffects[0]).toEqual({
      type: 'NOTIFY_APPROVER',
      recipientId: 'mgr-backup',
      stageId: 'stage-manager',
      workflowId: 'wf-time-off-v1'
    });
  });

  it('3b. Out-of-office delegation: expired DelegationRule is rejected', () => {
    const delegations: DelegationRule[] = [
      {
        fromActorId: 'mgr-1',
        toActorId: 'mgr-backup',
        startAt: '2026-05-01T00:00:00.000Z',
        endAt: '2026-05-15T23:59:59.000Z'
      }
    ];

    const result = evaluateWorkflow({
      definition: threeStageTimeOffDefinition,
      delegations,
      events: [
        { type: 'SUBMIT', actorId: 'emp-1', timestamp: '2026-06-02T09:00:00.000Z' },
        {
          type: 'APPROVE',
          actorId: 'mgr-backup',
          stageId: 'stage-manager',
          timestamp: '2026-06-02T12:00:00.000Z',
          idempotencyKey: 'expired-delegate-approve'
        }
      ]
    });

    expect(result.state.status).toBe('PENDING');
    expect(result.state.currentStageId).toBe('stage-manager');
    expect(result.state.assignedApproverIds).toEqual(['mgr-1']);
    expect(result.rejectedEvents).toHaveLength(1);
    expect(result.rejectedEvents[0]?.code).toBe('DELEGATION_EXPIRED');
  });

  it('3c. Explicit DELEGATE event authorizes delegate until expiresAt and rejects when allowDelegation is false', () => {
    const result = evaluateWorkflow({
      definition: threeStageTimeOffDefinition,
      events: [
        { type: 'SUBMIT', actorId: 'emp-1', timestamp: '2026-06-01T09:00:00.000Z' },
        {
          type: 'DELEGATE',
          fromActorId: 'mgr-1',
          toActorId: 'mgr-temp',
          stageId: 'stage-manager',
          timestamp: '2026-06-01T10:00:00.000Z',
          expiresAt: '2026-06-02T10:00:00.000Z'
        },
        {
          type: 'APPROVE',
          actorId: 'mgr-temp',
          stageId: 'stage-manager',
          timestamp: '2026-06-01T11:00:00.000Z',
          idempotencyKey: 'explicit-del-1'
        },
        {
          type: 'APPROVE',
          actorId: 'head-1',
          stageId: 'stage-dept-head',
          timestamp: '2026-06-01T12:00:00.000Z',
          idempotencyKey: 'head-ok-1'
        },
        {
          type: 'DELEGATE',
          fromActorId: 'hr-1',
          toActorId: 'hr-backup',
          stageId: 'stage-hr',
          timestamp: '2026-06-01T13:00:00.000Z',
          expiresAt: '2026-06-03T13:00:00.000Z'
        }
      ]
    });

    expect(result.state.currentStageId).toBe('stage-hr');
    expect(result.rejectedEvents).toHaveLength(1);
    expect(result.rejectedEvents[0]?.code).toBe('DELEGATION_NOT_ALLOWED');
    expect(result.state.outboxEffects.some((e) => e.type === 'NOTIFY_DELEGATE')).toBe(true);
  });

  it('4. SLA auto-escalation: TICK_SLA past slaHours escalates to escalationStageId and records escalated: true in history', () => {
    const result = evaluateWorkflow({
      definition: threeStageTimeOffDefinition,
      events: [
        { type: 'SUBMIT', actorId: 'emp-1', timestamp: '2026-06-01T09:00:00.000Z' },
        // 12 hours elapsed (< 24h SLA) -> NOOP
        { type: 'TICK_SLA', asOfTimestamp: '2026-06-01T21:00:00.000Z' },
        // 24 hours elapsed (>= 24h SLA) -> escalates to stage-dept-head
        { type: 'TICK_SLA', asOfTimestamp: '2026-06-02T09:00:00.000Z' }
      ]
    });

    expect(result.rejectedEvents).toEqual([]);
    expect(result.state.status).toBe('PENDING');
    expect(result.state.currentStageId).toBe('stage-dept-head');
    expect(result.state.assignedApproverIds).toEqual(['head-1']);

    const escalationEntry = result.state.history.find((h) => h.eventType === 'TICK_SLA');
    expect(escalationEntry).toBeDefined();
    expect(escalationEntry?.escalated).toBe(true);
    expect(escalationEntry?.fromStageId).toBe('stage-manager');
    expect(escalationEntry?.toStageId).toBe('stage-dept-head');

    expect(result.auditTrail[1]?.outcome).toBe('NOOP');
    expect(result.auditTrail[2]?.outcome).toBe('APPLIED');
    expect(
      result.state.outboxEffects.some(
        (e) =>
          e.type === 'NOTIFY_ESCALATION' &&
          e.recipientId === 'head-1' &&
          e.fromStageId === 'stage-manager' &&
          e.toStageId === 'stage-dept-head'
      )
    ).toBe(true);
  });

  it('5. Terminal-state immutability: events arriving after APPROVED, REJECTED, or CANCELLED are rejected without mutating state', () => {
    // 5a: After APPROVED
    const singleStageDef: WorkflowDefinition = {
      workflowId: 'wf-single',
      name: 'Single Stage',
      stages: [
        {
          stageId: 's1',
          approverRole: 'MANAGER',
          approverIds: ['mgr-1'],
          slaHours: 24,
          allowDelegation: false
        }
      ]
    };

    const approvedRes = evaluateWorkflow({
      definition: singleStageDef,
      events: [
        { type: 'SUBMIT', actorId: 'emp-1', timestamp: '2026-06-01T09:00:00.000Z' },
        {
          type: 'APPROVE',
          actorId: 'mgr-1',
          stageId: 's1',
          timestamp: '2026-06-01T10:00:00.000Z',
          idempotencyKey: 'k1'
        },
        { type: 'CANCEL', actorId: 'emp-1', timestamp: '2026-06-01T11:00:00.000Z' },
        { type: 'TICK_SLA', asOfTimestamp: '2026-06-05T11:00:00.000Z' }
      ]
    });

    expect(approvedRes.state.status).toBe('APPROVED');
    expect(approvedRes.rejectedEvents).toHaveLength(2);
    expect(approvedRes.rejectedEvents.every((r) => r.code === 'TERMINAL_STATE_IMMUTABLE')).toBe(
      true
    );

    // 5b: After REJECTED
    const rejectedRes = evaluateWorkflow({
      definition: singleStageDef,
      events: [
        { type: 'SUBMIT', actorId: 'emp-1', timestamp: '2026-06-01T09:00:00.000Z' },
        {
          type: 'REJECT',
          actorId: 'mgr-1',
          stageId: 's1',
          timestamp: '2026-06-01T10:00:00.000Z',
          idempotencyKey: 'rej-1',
          reason: 'Insufficient coverage'
        },
        {
          type: 'APPROVE',
          actorId: 'mgr-1',
          stageId: 's1',
          timestamp: '2026-06-01T11:00:00.000Z',
          idempotencyKey: 'late-approve'
        }
      ]
    });

    expect(rejectedRes.state.status).toBe('REJECTED');
    expect(rejectedRes.rejectedEvents).toHaveLength(1);
    expect(rejectedRes.rejectedEvents[0]?.code).toBe('TERMINAL_STATE_IMMUTABLE');

    // 5c: After CANCELLED
    const cancelledRes = evaluateWorkflow({
      definition: singleStageDef,
      events: [
        { type: 'SUBMIT', actorId: 'emp-1', timestamp: '2026-06-01T09:00:00.000Z' },
        {
          type: 'CANCEL',
          actorId: 'emp-1',
          timestamp: '2026-06-01T09:30:00.000Z',
          reason: 'Plans changed'
        },
        {
          type: 'APPROVE',
          actorId: 'mgr-1',
          stageId: 's1',
          timestamp: '2026-06-01T10:00:00.000Z',
          idempotencyKey: 'post-cancel'
        }
      ]
    });

    expect(cancelledRes.state.status).toBe('CANCELLED');
    expect(cancelledRes.rejectedEvents).toHaveLength(1);
    expect(cancelledRes.rejectedEvents[0]?.code).toBe('TERMINAL_STATE_IMMUTABLE');
  });

  it('6. Self-approval block: submitter approving own request is rejected unless allowSelfApproval is true', () => {
    const blockedDef: WorkflowDefinition = {
      workflowId: 'wf-comp-change',
      name: 'Compensation Change',
      stages: [
        {
          stageId: 'stage-mgr',
          approverRole: 'MANAGER',
          approverIds: ['mgr-1'],
          slaHours: 24,
          allowDelegation: false
        }
      ]
    };

    const blockedResult = evaluateWorkflow({
      definition: blockedDef,
      events: [
        { type: 'SUBMIT', actorId: 'mgr-1', timestamp: '2026-06-01T09:00:00.000Z' },
        {
          type: 'APPROVE',
          actorId: 'mgr-1',
          stageId: 'stage-mgr',
          timestamp: '2026-06-01T09:05:00.000Z',
          idempotencyKey: 'self-1'
        }
      ]
    });

    expect(blockedResult.state.status).toBe('PENDING');
    expect(blockedResult.rejectedEvents).toHaveLength(1);
    expect(blockedResult.rejectedEvents[0]?.code).toBe('SELF_APPROVAL_FORBIDDEN');

    const allowedDef: WorkflowDefinition = {
      ...blockedDef,
      stages: [{ ...blockedDef.stages[0]!, allowSelfApproval: true }]
    };

    const allowedResult = evaluateWorkflow({
      definition: allowedDef,
      events: [
        { type: 'SUBMIT', actorId: 'mgr-1', timestamp: '2026-06-01T09:00:00.000Z' },
        {
          type: 'APPROVE',
          actorId: 'mgr-1',
          stageId: 'stage-mgr',
          timestamp: '2026-06-01T09:05:00.000Z',
          idempotencyKey: 'self-2'
        }
      ]
    });

    expect(allowedResult.rejectedEvents).toEqual([]);
    expect(allowedResult.state.status).toBe('APPROVED');
  });

  it('7. Deterministic snapshotId: identical inputs yield identical SHA-256 snapshotId and auditTrail', () => {
    const events: WorkflowEvent[] = [
      { type: 'SUBMIT', actorId: 'emp-1', timestamp: '2026-06-01T09:00:00.000Z' },
      {
        type: 'APPROVE',
        actorId: 'mgr-1',
        stageId: 'stage-manager',
        timestamp: '2026-06-01T10:00:00.000Z',
        idempotencyKey: 'det-1'
      }
    ];

    const run1 = evaluateWorkflow({
      definition: threeStageTimeOffDefinition,
      events
    });

    // Reorder object keys in a cloned definition to prove canonical serialization.
    const reorderedDefinition: WorkflowDefinition = {
      terminalStates: ['APPROVED', 'REJECTED', 'CANCELLED'],
      name: 'Standard Time-Off Approval',
      workflowId: 'wf-time-off-v1',
      stages: threeStageTimeOffDefinition.stages.map((s) => ({
        allowDelegation: s.allowDelegation,
        slaHours: s.slaHours,
        approverRole: s.approverRole,
        stageId: s.stageId,
        ...(s.name !== undefined ? { name: s.name } : {}),
        ...(s.approverIds !== undefined ? { approverIds: [...s.approverIds] } : {}),
        ...(s.escalationStageId !== undefined ? { escalationStageId: s.escalationStageId } : {})
      }))
    };

    const run2 = evaluateWorkflow({
      definition: reorderedDefinition,
      events
    });

    expect(run1.state.snapshotId).toMatch(/^[a-f0-9]{64}$/);
    expect(run1.state.snapshotId).toBe(run2.state.snapshotId);
    expect(run1.auditTrail).toEqual(run2.auditTrail);
    expect(run1.state.outboxEffects).toEqual(run2.state.outboxEffects);
  });

  it('supports top-level asOfTimestamp for implicit SLA escalation', () => {
    const result = evaluateWorkflow({
      definition: threeStageTimeOffDefinition,
      events: [{ type: 'SUBMIT', actorId: 'emp-1', timestamp: '2026-06-01T09:00:00.000Z' }],
      asOfTimestamp: '2026-06-02T10:00:00.000Z'
    });

    expect(result.state.status).toBe('PENDING');
    expect(result.state.currentStageId).toBe('stage-dept-head');
    expect(result.state.history.at(-1)?.escalated).toBe(true);
  });
});
