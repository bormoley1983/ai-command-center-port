/**
 * Canonical error envelope (technical spec: error envelopes carry a code,
 * a user-facing message, a correlation ID and retryability).
 *
 * Every non-2xx JSON response the server emits goes through sendError so
 * the shape stays consistent across 403/404/500 paths and clients can
 * always quote the correlationId when reporting a problem.
 */
import { randomUUID } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import type { ErrorResponse } from '../shared/types.js';

/** Send a typed error envelope and finish the reply. */
export function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
  retryable = false,
): void {
  const body: ErrorResponse = {
    code,
    message,
    correlationId: randomUUID(),
    retryable,
  };
  reply.code(statusCode).type('application/json').send(body);
}
