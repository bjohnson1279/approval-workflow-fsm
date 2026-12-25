import { z } from 'zod';
import {
  ApproveEventSchema,
  AuditOutcomeSchema,
  DelegateEventSchema,
  DelegationRuleSchema,
  isoTimestampSchema,
  OutboxEffectSchema,
  RejectEventSchema,
  REJECTION_CODES,
  RequestChangesEventSchema,
  RequestDataSchema,
  ResubmitEventSchema,
  RoleAssignmentsSchema,
  WorkCalendarSchema,
  WorkflowDefinitionSchema,
  WorkflowStateSchema
} from './workflow.js';

const id = z.string().min(1);
const calendarDateSchema = z.iso.date();
/** Ten years either way; far beyond any onboarding, and safely inside the Date range. */
const MAX_OFFSET_DAYS = 3650;
const reminderDaysSchema = z.array(z.number().int().min(0).max(MAX_OFFSET_DAYS));

export const ChecklistStatusSchema = z.enum([
  'NOT_STARTED',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED'
]);

export const TaskStatusSchema = z.enum([
  'WAITING',
  'OPEN',
  'BLOCKED',
  'AWAITING_APPROVAL',
  'DONE',
  'SKIPPED'
]);

export const TaskOwnerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('NEW_HIRE') }).strict(),
  z.object({ type: z.literal('ACTORS'), actorIds: z.array(id).min(1) }).strict(),
  z.object({ type: z.literal('ROLE'), role: id }).strict()
]);

export const SubmittedDocumentSchema = z
  .object({ documentType: id, reference: id, signedBy: z.array(id).optional() })
  .strict();

export const ChecklistTaskDefinitionSchema = z
  .object({
    taskId: id,
    name: id,
    owner: TaskOwnerSchema,
    required: z.boolean().optional(),
    dependsOn: z.array(id).optional(),
    dueOffsetDays: z.number().int().min(-MAX_OFFSET_DAYS).max(MAX_OFFSET_DAYS).optional(),
    dueDayType: z.enum(['WORKING', 'CALENDAR']).optional(),
    reminderDaysBefore: reminderDaysSchema.optional(),
    requiredDocuments: z
      .array(
        z
          .object({
            documentType: id,
            signatures: z.array(z.enum(['NEW_HIRE', 'TASK_OWNER'])).optional()
          })
          .strict()
      )
      .optional(),
    approval: WorkflowDefinitionSchema.optional()
  })
  .strict();

export const ChecklistDefinitionSchema = z
  .object({
    checklistId: id,
    name: id,
    tasks: z.array(ChecklistTaskDefinitionSchema).min(1),
    calendar: WorkCalendarSchema.optional(),
    reminderDaysBefore: reminderDaysSchema.optional(),
    managerRoles: z.array(id).optional()
  })
  .strict();

const taskEventFields = {
  actorId: id,
  taskId: id,
  timestamp: isoTimestampSchema,
  idempotencyKey: id
};

export const ChecklistEventSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('START'),
      actorId: id,
      newHireId: id,
      startDate: calendarDateSchema,
      timestamp: isoTimestampSchema
    })
    .strict(),
  z
    .object({
      type: z.literal('COMPLETE_TASK'),
      ...taskEventFields,
      documents: z.array(SubmittedDocumentSchema).optional(),
      approvalData: RequestDataSchema.optional(),
      comment: z.string().optional()
    })
    .strict(),
  z.object({ type: z.literal('SKIP_TASK'), ...taskEventFields, reason: id }).strict(),
  z.object({ type: z.literal('BLOCK_TASK'), ...taskEventFields, reason: id }).strict(),
  z.object({ type: z.literal('UNBLOCK_TASK'), ...taskEventFields }).strict(),
  z
    .object({
      type: z.literal('TASK_APPROVAL'),
      taskId: id,
      approval: z.discriminatedUnion('type', [
        ApproveEventSchema,
        RejectEventSchema,
        RequestChangesEventSchema,
        ResubmitEventSchema,
        DelegateEventSchema
      ])
    })
    .strict(),
  z
    .object({
      type: z.literal('CHANGE_START_DATE'),
      actorId: id,
      startDate: calendarDateSchema,
      timestamp: isoTimestampSchema
    })
    .strict(),
  z
    .object({
      type: z.literal('CANCEL'),
      actorId: id,
      timestamp: isoTimestampSchema,
      reason: z.string().optional()
    })
    .strict(),
  z.object({ type: z.literal('TICK'), asOfTimestamp: isoTimestampSchema }).strict()
]);

const ChecklistEventTypeSchema = z.enum([
  'START',
  'COMPLETE_TASK',
  'SKIP_TASK',
  'BLOCK_TASK',
  'UNBLOCK_TASK',
  'TASK_APPROVAL',
  'CHANGE_START_DATE',
  'CANCEL',
  'TICK'
]);

const taskEffectFields = { recipientId: z.string(), checklistId: z.string(), taskId: z.string() };

export const ChecklistEffectSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('NOTIFY_TASK_READY'),
      ...taskEffectFields,
      dueDate: z.string().nullable()
    })
    .strict(),
  z
    .object({ type: z.literal('NOTIFY_TASK_OVERDUE'), ...taskEffectFields, dueDate: z.string() })
    .strict(),
  z
    .object({ type: z.literal('REMIND_TASK_OWNER'), ...taskEffectFields, dueDate: z.string() })
    .strict(),
  z
    .object({
      type: z.literal('NOTIFY_DUE_DATE_CHANGED'),
      ...taskEffectFields,
      dueDate: z.string()
    })
    .strict(),
  z
    .object({ type: z.literal('NOTIFY_TASK_BLOCKED'), ...taskEffectFields, reason: z.string() })
    .strict(),
  z
    .object({
      type: z.literal('NOTIFY_CHECKLIST_COMPLETED'),
      recipientId: z.string(),
      checklistId: z.string()
    })
    .strict(),
  z
    .object({
      type: z.literal('NOTIFY_CHECKLIST_CANCELLED'),
      recipientId: z.string(),
      checklistId: z.string(),
      reason: z.string().optional()
    })
    .strict(),
  z
    .object({
      type: z.literal('TASK_APPROVAL_EFFECT'),
      checklistId: z.string(),
      taskId: z.string(),
      effect: OutboxEffectSchema
    })
    .strict()
]);

export const ChecklistTaskStateSchema = z
  .object({
    taskId: z.string(),
    status: TaskStatusSchema,
    assigneeIds: z.array(z.string()),
    dueDate: z.string().nullable(),
    completedBy: z.string().nullable(),
    completedAt: z.string().nullable(),
    reason: z.string().nullable(),
    documents: z.array(SubmittedDocumentSchema),
    overdueNotifiedFor: z.string().nullable(),
    lastRemindedOn: z.string().nullable().optional(),
    approvals: z.array(WorkflowStateSchema)
  })
  .strict();

export const ChecklistStateSchema = z
  .object({
    snapshotId: z.string(),
    status: ChecklistStatusSchema,
    initiatorId: z.string().nullable(),
    newHireId: z.string().nullable(),
    startDate: z.string().nullable(),
    completedAt: z.string().nullable(),
    tasks: z.array(ChecklistTaskStateSchema),
    processedEventKeys: z.array(z.string()),
    lastEventAt: z.string().nullable(),
    history: z.array(
      z
        .object({
          eventType: ChecklistEventTypeSchema,
          taskId: z.string().nullable(),
          actorId: z.string().nullable(),
          timestamp: z.string(),
          details: z.string()
        })
        .strict()
    ),
    outboxEffects: z.array(ChecklistEffectSchema)
  })
  .strict();

export const EvaluateChecklistRequestSchema = z
  .object({
    definition: ChecklistDefinitionSchema,
    initialState: ChecklistStateSchema.optional(),
    events: z.array(ChecklistEventSchema),
    delegations: z.array(DelegationRuleSchema).optional(),
    roleAssignments: RoleAssignmentsSchema.optional()
  })
  .strict();

export const EvaluateChecklistResponseSchema = z
  .object({
    state: ChecklistStateSchema,
    outboxEffects: z.array(ChecklistEffectSchema),
    rejectedEvents: z.array(
      z
        .object({
          event: ChecklistEventSchema,
          code: z.enum([
            ...REJECTION_CODES,
            'INVALID_CHECKLIST_DEFINITION',
            'INVALID_START_DATE',
            'INVALID_CHECKLIST_STATUS',
            'INVALID_TASK_STATUS',
            'UNKNOWN_TASK',
            'UNAUTHORIZED_ACTOR',
            'MISSING_DOCUMENT'
          ]),
          message: z.string()
        })
        .strict()
    ),
    auditTrail: z.array(
      z
        .object({
          sequence: z.number().int().positive(),
          eventType: ChecklistEventTypeSchema,
          taskId: z.string().nullable(),
          timestamp: z.string(),
          actorId: z.string().nullable(),
          outcome: AuditOutcomeSchema,
          fromStatus: ChecklistStatusSchema,
          toStatus: ChecklistStatusSchema,
          details: z.string()
        })
        .strict()
    )
  })
  .strict();

export type EvaluateChecklistRequest = z.infer<typeof EvaluateChecklistRequestSchema>;
export type EvaluateChecklistResponse = z.infer<typeof EvaluateChecklistResponseSchema>;
