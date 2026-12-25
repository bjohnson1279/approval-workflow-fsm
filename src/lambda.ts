import awsLambdaFastify from '@fastify/aws-lambda';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, Context } from 'aws-lambda';
import { buildApp } from './api/app.js';

type LambdaProxyHandler = (
  event: APIGatewayProxyEventV2,
  context: Context
) => Promise<APIGatewayProxyResultV2>;

let cachedHandler: LambdaProxyHandler | null = null;

async function getHandler(): Promise<LambdaProxyHandler> {
  if (!cachedHandler) {
    const app = await buildApp({ logger: false, enableDocs: false });
    cachedHandler = awsLambdaFastify(app) as unknown as LambdaProxyHandler;
    await app.ready();
  }
  return cachedHandler;
}

export const handler: LambdaProxyHandler = async (event, context) => {
  const proxy = await getHandler();
  return proxy(event, context);
};
