import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ProblemError, sendProblem } from '../api/problem.js';
import {
  RequestDataSchema,
  TransitionEntrySchema,
  WorkflowStatusSchema
} from '../schemas/index.js';
import { LEAVE_TYPES } from './leave-policy.js';
import type { LeaveService, LeaveView } from './leave-service.js';

export interface ServiceAppOptions {
  service: LeaveService;
  /** Returns the verified identity of the caller, or undefined if there is none. */
  identify: (request: FastifyRequest) => string | undefined;
  logger?: boolean;
}

const textSchema = z.string().trim().min(1).max(2000);

const LeaveFormSchema = z
  .object({
    leaveType: z.enum(LEAVE_TYPES),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    note: textSchema.optional()
  })
  .strict();

const stageId = z.string().min(1).max(200);

const LeaveActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('APPROVE'), stageId, comment: textSchema.optional() }).strict(),
  z.object({ type: z.literal('REJECT'), stageId, reason: textSchema }).strict(),
  z.object({ type: z.literal('REQUEST_CHANGES'), stageId, reason: textSchema }).strict(),
  z
    .object({
      type: z.literal('RESUBMIT'),
      leave: LeaveFormSchema.optional(),
      comment: textSchema.optional()
    })
    .strict(),
  z.object({ type: z.literal('CANCEL'), reason: textSchema.optional() }).strict()
]);

const IdempotencyHeaderSchema = z.object({ 'idempotency-key': z.string().min(1).max(200) });
const ParamsSchema = z.object({ id: z.string().min(1).max(100) });

const LeaveRequestSchema = z.object({
  id: z.string(),
  status: WorkflowStatusSchema,
  submitterId: z.string(),
  submitterName: z.string(),
  createdAt: z.string(),
  leave: RequestDataSchema,
  currentStageId: z.string().nullable(),
  waitingOn: z.array(z.string()),
  history: z.array(TransitionEntrySchema)
});

// The history can be long, and carries comments that a list has no room for.
const LeaveRequestListSchema = z.object({
  items: z.array(LeaveRequestSchema.omit({ history: true }))
});

function toResponse(view: LeaveView) {
  const { id, submitterId, submitterName, createdAt, waitingOn, state } = view;
  return {
    id,
    status: state.status,
    submitterId,
    submitterName,
    createdAt,
    leave: state.requestData ?? {},
    currentStageId: state.currentStageId,
    waitingOn,
    history: state.history
  };
}

export function buildServiceApp({
  service,
  identify,
  logger = false
}: ServiceAppOptions): FastifyInstance {
  const app = Fastify({ logger }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(sendProblem);

  const requireActor = (request: FastifyRequest): string => {
    const actorId = identify(request);
    if (!actorId) throw new ProblemError(401, 'NOT_SIGNED_IN', 'Sign in to use this service.');
    return actorId;
  };
  // Before validation, so that a stranger learns nothing about the API from its errors.
  app.addHook('onRequest', async (request) => {
    requireActor(request);
  });

  app.post(
    '/v1/leave-requests',
    {
      schema: {
        headers: IdempotencyHeaderSchema,
        body: LeaveFormSchema,
        response: { 200: LeaveRequestSchema, 201: LeaveRequestSchema }
      }
    },
    async (request, reply) => {
      const { request: saved, created } = await service.submit(
        requireActor(request),
        request.headers['idempotency-key'],
        request.body
      );
      return reply.code(created ? 201 : 200).send(toResponse(saved));
    }
  );

  app.get(
    '/v1/leave-requests',
    {
      schema: {
        // Required, so that leaving it out can't look like a list of everything.
        querystring: z.object({ waitingFor: z.literal('me') }).strict(),
        response: { 200: LeaveRequestListSchema }
      }
    },
    async (request) => ({
      items: (await service.listWaitingFor(requireActor(request))).map(toResponse)
    })
  );

  app.get(
    '/v1/leave-requests/:id',
    { schema: { params: ParamsSchema, response: { 200: LeaveRequestSchema } } },
    async (request) => toResponse(await service.get(requireActor(request), request.params.id))
  );

  app.post(
    '/v1/leave-requests/:id/actions',
    {
      schema: {
        params: ParamsSchema,
        headers: IdempotencyHeaderSchema,
        body: LeaveActionSchema,
        response: { 200: LeaveRequestSchema }
      }
    },
    async (request) =>
      toResponse(
        await service.act(
          requireActor(request),
          request.params.id,
          request.headers['idempotency-key'],
          request.body
        )
      )
  );

  return app;
}
