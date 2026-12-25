import awsLambdaFastify from '@fastify/aws-lambda';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { expect, it, vi } from 'vitest';
import { buildServiceApp } from '../../src/service/app.js';
import { setUp } from './helpers.js';

vi.stubEnv('ACTOR_CLAIM', 'sub');
vi.stubEnv('TABLE_NAME', 'unused');
vi.stubEnv('AWS_REGION', 'us-west-2');

it('takes the identity from the verified token and ignores headers', async () => {
  const { identifyFromGateway } = await import('../../src/service/handlers/api.js');
  const { service, submit } = setUp();
  const { body } = await submit('emp');
  const handler = awsLambdaFastify(buildServiceApp({ service, identify: identifyFromGateway }));

  const call = async (claims?: Record<string, string>): Promise<number> => {
    const event = {
      version: '2.0',
      rawPath: `/v1/leave-requests/${body.id}`,
      headers: {
        'x-user-id': 'emp',
        'x-apigateway-event': encodeURIComponent(
          JSON.stringify({ requestContext: { authorizer: { jwt: { claims: { sub: 'emp' } } } } })
        )
      },
      requestContext: {
        http: { method: 'GET' },
        ...(claims ? { authorizer: { jwt: { claims } } } : {})
      }
    } as unknown as APIGatewayProxyEventV2;
    return (await handler(event, {} as never)).statusCode;
  };
  expect(await call({ sub: 'emp' })).toBe(200);
  expect(await call({ sub: 'other' })).toBe(404);
  expect(await call()).toBe(401);
});
