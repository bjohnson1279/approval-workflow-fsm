import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

interface ValidationIssue {
  instancePath?: string;
  message?: string;
}

/** An expected failure that the caller should be told about. */
export class ProblemError extends Error {
  constructor(
    readonly statusCode: number,
    readonly problemCode: string,
    message: string
  ) {
    super(message);
    this.name = 'Request Error';
  }
}

/** Fastify error handler that answers with RFC 9457 problem details. */
export function sendProblem(
  error: FastifyError | ProblemError,
  request: FastifyRequest,
  reply: FastifyReply
): FastifyReply {
  const contentType = 'application/problem+json; charset=utf-8';

  if ('validation' in error && (error.code === 'FST_ERR_VALIDATION' || error.validation)) {
    const issues = (error.validation ?? []) as ValidationIssue[];
    return reply
      .code(400)
      .header('content-type', contentType)
      .send({
        type: 'https://httpstatuses.com/400',
        title: 'Validation Error',
        status: 400,
        detail: error.message || 'Request validation failed.',
        instance: request.url,
        errors: issues.map((issue) => ({
          path: issue.instancePath ? issue.instancePath.replace(/^\//, '').replace(/\//g, '.') : '',
          message: issue.message ?? 'Invalid value'
        }))
      });
  }

  const status =
    typeof error.statusCode === 'number' && error.statusCode >= 400 ? error.statusCode : 500;
  if (status >= 500) request.log.error(error);

  return reply
    .code(status)
    .header('content-type', contentType)
    .send({
      type: `https://httpstatuses.com/${status}`,
      title: status >= 500 ? 'Internal Server Error' : error.name || 'Request Error',
      status,
      detail: status >= 500 ? 'An unexpected error occurred.' : error.message,
      instance: request.url,
      ...(error instanceof ProblemError ? { code: error.problemCode } : {})
    });
}
