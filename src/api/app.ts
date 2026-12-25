import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider
} from 'fastify-type-provider-zod';
import { evaluateChecklist, evaluateWorkflow } from '../domain/index.js';
import {
  EvaluateChecklistRequestSchema,
  EvaluateChecklistResponseSchema,
  EvaluateWorkflowRequestSchema,
  EvaluateWorkflowResponseSchema,
  HealthResponseSchema,
  ProblemDetailsSchema
} from '../schemas/index.js';
import { sendProblem } from './problem.js';

export interface BuildAppOptions {
  logger?: boolean;
  enableDocs?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const {
    logger = false,
    enableDocs = process.env.ENABLE_DOCS !== 'false'
  } = options;

  const app = Fastify({ logger }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  if (enableDocs) {
    await app.register(fastifySwagger, {
      openapi: {
        openapi: '3.1.0',
        info: {
          title: 'approval-workflow-fsm API',
          description:
            'Pure, zero-I/O deterministic finite state machine for multi-step HR approval workflows.',
          version: '1.0.0'
        },
        tags: [
          { name: 'System', description: 'Service health and diagnostics' },
          { name: 'Workflows', description: 'Deterministic HR approval workflow evaluation' },
          { name: 'Checklists', description: 'Deterministic onboarding checklist evaluation' }
        ]
      },
      transform: jsonSchemaTransform
    });

    await app.register(fastifySwaggerUi, {
      routePrefix: '/docs',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: false
      }
    });
  }

  app.setErrorHandler(sendProblem);

  app.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Service health check',
        response: {
          200: HealthResponseSchema
        }
      }
    },
    async () => ({
      status: 'ok' as const,
      service: 'approval-workflow-fsm' as const,
      version: '1.0.0'
    })
  );

  app.post(
    '/v1/workflows/evaluate',
    {
      schema: {
        tags: ['Workflows'],
        summary: 'Evaluate a multi-step HR approval workflow deterministically',
        body: EvaluateWorkflowRequestSchema,
        response: {
          200: EvaluateWorkflowResponseSchema,
          400: ProblemDetailsSchema,
          422: ProblemDetailsSchema
        }
      }
    },
    async (request, reply) => {
      const result = evaluateWorkflow(request.body);
      return reply.code(200).send({
        state: result.state,
        outboxEffects: result.state.outboxEffects,
        rejectedEvents: result.rejectedEvents,
        auditTrail: result.auditTrail
      });
    }
  );

  app.post(
    '/v1/checklists/evaluate',
    {
      schema: {
        tags: ['Checklists'],
        summary: 'Evaluate an onboarding checklist deterministically',
        body: EvaluateChecklistRequestSchema,
        response: {
          200: EvaluateChecklistResponseSchema,
          400: ProblemDetailsSchema
        }
      }
    },
    async (request, reply) => {
      const result = evaluateChecklist(request.body);
      return reply.code(200).send({
        state: result.state,
        outboxEffects: result.state.outboxEffects,
        rejectedEvents: result.rejectedEvents,
        auditTrail: result.auditTrail
      });
    }
  );

  return app;
}
