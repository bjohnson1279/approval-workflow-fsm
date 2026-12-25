import { z } from 'zod';

export const isoTimestampSchema = z.string().datetime({ offset: true });

export const TerminalStatusSchema = z.enum(['APPROVED', 'REJECTED', 'CANCELLED']);

export const WorkflowStatusSchema = z.enum([
  'DRAFT',
  'PENDING',
  'CHANGES_REQUESTED',
  'APPROVED',
  'REJECTED',
  'CANCELLED'
]);

const requestValueSchema = z.union([z.string(), z.number(), z.boolean()]);

export const RequestDataSchema = z.record(z.string(), requestValueSchema);

export const FieldDefinitionSchema = z
  .object({
    name: z.string().min(1),
    type: z.enum(['number', 'string', 'boolean', 'date']),
    required: z.boolean().optional(),
    allowedValues: z.array(z.string()).min(1).optional()
  })
  .strict();

export const RuleComparisonSchema = z
  .object({
    field: z.string().min(1),
    op: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in']),
    value: z.union([requestValueSchema, z.array(requestValueSchema).min(1)])
  })
  .strict();

export const StageConditionSchema = z.union([
  z.object({ all: z.array(RuleComparisonSchema).min(1) }).strict(),
  z.object({ any: z.array(RuleComparisonSchema).min(1) }).strict()
]);

export const VotingSettingsSchema = z
  .object({
    rejection: z.enum(['FINAL', 'COUNTED']).optional(),
    submitterInAll: z.enum(['EXCLUDED', 'INCLUDED']).optional(),
    onEscalation: z.enum(['DROP_VOTES', 'KEEP_VOTES']).optional()
  })
  .strict();

export const ChangeSettingsSchema = z
  .object({
    allowed: z.boolean().optional(),
    onResubmit: z.enum(['RESTART', 'RESUME']).optional()
  })
  .strict();

export const ReminderSettingsSchema = z
  .object({
    hoursBeforeDeadline: z.array(z.number().positive()).optional(),
    changesEveryHours: z.number().nonnegative().optional()
  })
  .strict();

const timeOfDaySchema = z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/);

export const WorkCalendarSchema = z
  .object({
    timeZone: z.string().min(1),
    workDays: z.array(z.enum(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'])).min(1).optional(),
    hours: z.object({ start: timeOfDaySchema, end: timeOfDaySchema }).strict().optional(),
    holidays: z.array(z.iso.date()).optional()
  })
  .strict();

export const StageDefinitionSchema = z
  .object({
    stageId: z.string().min(1),
    name: z.string().min(1).optional(),
    approverRole: z.string().min(1),
    approverIds: z.array(z.string().min(1)).optional(),
    slaHours: z.number().positive(),
    slaClock: z.enum(['WORKING', 'ELAPSED']).optional(),
    escalationStageId: z.string().min(1).optional(),
    allowDelegation: z.boolean(),
    allowSelfApproval: z.boolean().optional(),
    when: StageConditionSchema.optional(),
    requiredApprovals: z.union([z.number().int().min(1), z.literal('ALL')]).optional(),
    voting: VotingSettingsSchema.optional(),
    changes: ChangeSettingsSchema.optional(),
    reminders: ReminderSettingsSchema.optional()
  })
  .strict();

export const WorkflowDefinitionSchema = z
  .object({
    workflowId: z.string().min(1),
    name: z.string().min(1),
    stages: z.array(StageDefinitionSchema).min(1),
    calendar: WorkCalendarSchema.optional(),
    fields: z.array(FieldDefinitionSchema).optional(),
    votingDefaults: VotingSettingsSchema.optional(),
    changeDefaults: ChangeSettingsSchema.optional(),
    reminderDefaults: ReminderSettingsSchema.optional(),
    terminalStates: z.array(TerminalStatusSchema).min(1).optional(),
    cancellerRoles: z.array(z.string().min(1)).optional()
  })
  .strict();

export const SubmitEventSchema = z
  .object({
    type: z.literal('SUBMIT'),
    actorId: z.string().min(1),
    timestamp: isoTimestampSchema,
    data: RequestDataSchema.optional()
  })
  .strict();

export const ApproveEventSchema = z
  .object({
    type: z.literal('APPROVE'),
    actorId: z.string().min(1),
    stageId: z.string().min(1),
    timestamp: isoTimestampSchema,
    idempotencyKey: z.string().min(1),
    comment: z.string().optional()
  })
  .strict();

export const RejectEventSchema = z
  .object({
    type: z.literal('REJECT'),
    actorId: z.string().min(1),
    stageId: z.string().min(1),
    timestamp: isoTimestampSchema,
    idempotencyKey: z.string().min(1),
    reason: z.string().min(1)
  })
  .strict();

export const RequestChangesEventSchema = z
  .object({
    type: z.literal('REQUEST_CHANGES'),
    actorId: z.string().min(1),
    stageId: z.string().min(1),
    timestamp: isoTimestampSchema,
    idempotencyKey: z.string().min(1),
    reason: z.string().min(1)
  })
  .strict();

export const ResubmitEventSchema = z
  .object({
    type: z.literal('RESUBMIT'),
    actorId: z.string().min(1),
    timestamp: isoTimestampSchema,
    idempotencyKey: z.string().min(1),
    data: RequestDataSchema.optional(),
    comment: z.string().optional()
  })
  .strict();

export const DelegateEventSchema = z
  .object({
    type: z.literal('DELEGATE'),
    fromActorId: z.string().min(1),
    toActorId: z.string().min(1),
    stageId: z.string().min(1),
    timestamp: isoTimestampSchema,
    expiresAt: isoTimestampSchema
  })
  .strict();

export const CancelEventSchema = z
  .object({
    type: z.literal('CANCEL'),
    actorId: z.string().min(1),
    timestamp: isoTimestampSchema,
    reason: z.string().optional()
  })
  .strict();

export const TickSlaEventSchema = z
  .object({
    type: z.literal('TICK_SLA'),
    asOfTimestamp: isoTimestampSchema
  })
  .strict();

export const WorkflowEventSchema = z.discriminatedUnion('type', [
  SubmitEventSchema,
  ApproveEventSchema,
  RejectEventSchema,
  RequestChangesEventSchema,
  ResubmitEventSchema,
  DelegateEventSchema,
  CancelEventSchema,
  TickSlaEventSchema
]);

export const DelegationRuleSchema = z
  .object({
    fromActorId: z.string().min(1),
    toActorId: z.string().min(1),
    startAt: isoTimestampSchema,
    endAt: isoTimestampSchema
  })
  .strict();

export const ActiveStageDelegationSchema = z
  .object({
    fromActorId: z.string().min(1),
    toActorId: z.string().min(1),
    stageId: z.string().min(1),
    createdAt: isoTimestampSchema,
    expiresAt: isoTimestampSchema
  })
  .strict();

export const WorkflowEventTypeSchema = z.enum([
  'SUBMIT',
  'APPROVE',
  'REJECT',
  'REQUEST_CHANGES',
  'RESUBMIT',
  'DELEGATE',
  'CANCEL',
  'TICK_SLA'
]);

export const TransitionEntrySchema = z
  .object({
    fromStatus: WorkflowStatusSchema,
    toStatus: WorkflowStatusSchema,
    fromStageId: z.string().nullable(),
    toStageId: z.string().nullable(),
    eventType: WorkflowEventTypeSchema,
    actorId: z.string().nullable(),
    timestamp: z.string(),
    reason: z.string().optional(),
    escalated: z.boolean(),
    restarted: z.boolean().optional(),
    previousData: RequestDataSchema.optional()
  })
  .strict();

export const OutboxEffectSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('NOTIFY_APPROVER'),
      recipientId: z.string(),
      stageId: z.string(),
      workflowId: z.string(),
      reason: z.string().optional()
    })
    .strict(),
  z
    .object({
      type: z.literal('NOTIFY_SUBMITTER'),
      recipientId: z.string(),
      status: TerminalStatusSchema,
      workflowId: z.string(),
      reason: z.string().optional()
    })
    .strict(),
  z
    .object({
      type: z.literal('NOTIFY_CHANGES_REQUESTED'),
      recipientId: z.string(),
      stageId: z.string(),
      workflowId: z.string(),
      reason: z.string()
    })
    .strict(),
  z
    .object({
      type: z.literal('NOTIFY_DELEGATE'),
      recipientId: z.string(),
      fromActorId: z.string(),
      stageId: z.string(),
      workflowId: z.string(),
      expiresAt: z.string()
    })
    .strict(),
  z
    .object({
      type: z.literal('NOTIFY_ESCALATION'),
      recipientId: z.string(),
      fromStageId: z.string(),
      toStageId: z.string(),
      workflowId: z.string(),
      elapsedHours: z.number()
    })
    .strict(),
  z
    .object({
      type: z.literal('REMIND_APPROVER'),
      recipientId: z.string(),
      stageId: z.string(),
      workflowId: z.string(),
      hoursLeft: z.number()
    })
    .strict(),
  z
    .object({
      type: z.literal('REMIND_SUBMITTER'),
      recipientId: z.string(),
      stageId: z.string(),
      workflowId: z.string(),
      hoursWaiting: z.number(),
      reason: z.string().optional()
    })
    .strict()
]);

export const WorkflowStateSchema = z
  .object({
    snapshotId: z.string(),
    status: WorkflowStatusSchema,
    submitterId: z.string().nullable(),
    requestData: RequestDataSchema.optional(),
    skippedStageIds: z.array(z.string()).optional(),
    currentStageId: z.string().nullable(),
    stageEnteredAt: z.string().nullable(),
    assignedApproverIds: z.array(z.string()),
    stageVotes: z
      .array(
        z
          .object({
            stageId: z.string(),
            decision: z.enum(['APPROVE', 'REJECT']),
            actorId: z.string(),
            onBehalfOf: z.array(z.string()),
            timestamp: z.string()
          })
          .strict()
      )
      .optional(),
    activeDelegations: z.array(ActiveStageDelegationSchema),
    processedEventKeys: z.array(z.string()),
    history: z.array(TransitionEntrySchema),
    lastEventAt: z.string().nullable().optional(),
    lastReminderAt: z.string().nullable().optional(),
    outboxEffects: z.array(OutboxEffectSchema)
  })
  .strict();

export const RoleAssignmentsSchema = z.record(z.string(), z.array(z.string().min(1)));

export const EvaluateWorkflowRequestSchema = z
  .object({
    definition: WorkflowDefinitionSchema,
    initialState: WorkflowStateSchema.optional(),
    events: z.array(WorkflowEventSchema),
    delegations: z.array(DelegationRuleSchema).optional(),
    roleAssignments: RoleAssignmentsSchema.optional(),
    asOfTimestamp: isoTimestampSchema.optional()
  })
  .strict();

export const REJECTION_CODES = [
  'TERMINAL_STATE_IMMUTABLE',
  'SELF_APPROVAL_FORBIDDEN',
  'INVALID_TRANSITION',
  'STAGE_MISMATCH',
  'UNAUTHORIZED_APPROVER',
  'UNAUTHORIZED_CANCELLER',
  'OUT_OF_ORDER_EVENT',
  'DELEGATION_NOT_ALLOWED',
  'DELEGATION_EXPIRED',
  'NO_ESCALATION_STAGE',
  'INVALID_WORKFLOW_DEFINITION',
  'INVALID_TIMESTAMP',
  'INVALID_REQUEST_DATA',
  'NO_APPLICABLE_STAGE',
  'ALREADY_DECIDED',
  'CHANGES_NOT_ALLOWED',
  'NOT_SUBMITTER'
] as const;

export const RejectedEventSchema = z
  .object({
    event: WorkflowEventSchema,
    code: z.enum(REJECTION_CODES),
    message: z.string()
  })
  .strict();

export const AuditOutcomeSchema = z.enum(['APPLIED', 'SKIPPED_IDEMPOTENT', 'REJECTED', 'NOOP']);

export const AuditEntrySchema = z
  .object({
    sequence: z.number().int().positive(),
    eventType: WorkflowEventTypeSchema,
    timestamp: z.string(),
    actorId: z.string().nullable(),
    outcome: AuditOutcomeSchema,
    fromStatus: WorkflowStatusSchema,
    toStatus: WorkflowStatusSchema,
    fromStageId: z.string().nullable(),
    toStageId: z.string().nullable(),
    details: z.string()
  })
  .strict();

export const EvaluateWorkflowResponseSchema = z
  .object({
    state: WorkflowStateSchema,
    outboxEffects: z.array(OutboxEffectSchema),
    rejectedEvents: z.array(RejectedEventSchema),
    auditTrail: z.array(AuditEntrySchema)
  })
  .strict();

export const HealthResponseSchema = z
  .object({
    status: z.literal('ok'),
    service: z.literal('approval-workflow-fsm'),
    version: z.string()
  })
  .strict();

export const ProblemDetailsSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string(),
  instance: z.string().optional(),
  /** A stable name for the problem, where the caller may want to react to it. */
  code: z.string().optional(),
  errors: z
    .array(
      z.object({
        path: z.string(),
        message: z.string()
      })
    )
    .optional()
});

export type EvaluateWorkflowRequest = z.infer<typeof EvaluateWorkflowRequestSchema>;
export type EvaluateWorkflowResponse = z.infer<typeof EvaluateWorkflowResponseSchema>;
export type ProblemDetails = z.infer<typeof ProblemDetailsSchema>;
