import awsLambdaFastify from '@fastify/aws-lambda';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import type { FastifyRequest } from 'fastify';
import { buildServiceApp } from '../app.js';
import { DynamoStore } from '../dynamo-store.js';
import { leavePolicy } from '../leave-policy.js';
import { LeaveService } from '../leave-service.js';
import { requireEnv } from './env.js';

const actorClaim = requireEnv('ACTOR_CLAIM');

/** API Gateway has already verified the token. Only its result is trusted, never a header. */
export function identifyFromGateway(request: FastifyRequest): string | undefined {
  const { awsLambda } = request as FastifyRequest & {
    awsLambda?: { event?: APIGatewayProxyEventV2WithJWTAuthorizer };
  };
  const claim = awsLambda?.event?.requestContext?.authorizer?.jwt?.claims?.[actorClaim];
  return typeof claim === 'string' && claim !== '' ? claim : undefined;
}

const app = buildServiceApp({
  service: new LeaveService(new DynamoStore(requireEnv('TABLE_NAME')), leavePolicy),
  identify: identifyFromGateway,
  logger: true
});

export const handler = awsLambdaFastify(app);
