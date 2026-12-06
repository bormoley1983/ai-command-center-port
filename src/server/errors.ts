/**
 * Canonical error envelope (technical spec: error envelopes carry a code,
 * a user-facing message, a correlation ID and retryability).
 *
 * Every non-2xx JSON response the server emits goes through sendError so
 * the shape stays consistent across 403/404/4xx/5xx paths and clients can
 * always quote the correlationId when reporting a problem.
 *
 * The correlationId IS the request identifier: Fastify assigns one id per
 * request and every request-scoped log line carries it, so a client
 * quoting the correlationId lands on exactly the log lines for that
 * request (F0 review item 6: the generated id used to be separate from
 * the logged request id).
 */
import { randomUUID } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import type { ErrorResponse } from '../shared/types.js';

/**
 * Send a typed error envelope and finish the reply.
 *
 * Returns the reply so async hooks can `return sendError(...)` — in
 * Fastify v5 an async hook must RETURN the reply to stop the request
 * lifecycle. Merely sending is not enough: the lifecycle would continue
 * into the route handler, which would attempt a second send and log
 * FST_ERR_REP_ALREADY_SENT (the CI failure this fix addresses).
 */
export function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
  retryable = false,
): FastifyReply {
  const requestId: unknown = reply.request.id;
  const correlationId =
    typeof requestId === 'string' && requestId !== '' ? requestId : randomUUID();
  const body: ErrorResponse = {
    code,
    message,
    correlationId,
    retryable,
  };
  reply.code(statusCode).type('application/json').header('x-request-id', correlationId).send(body);
  return reply;
}

/** Normalized envelope codes for the HTTP statuses F0 can produce. */
const STATUS_CODES: Readonly<Record<number, string>> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  409: 'conflict',
  415: 'unsupported_media_type',
  422: 'unprocessable',
  429: 'too_many_requests',
};

export interface ErrorEnvelopeMapping {
  statusCode: number;
  code: string;
  message: string;
  retryable: boolean;
}

/**
 * Map a thrown error to the shared envelope (F0 review item 6: the server
 * lacked a common error handler; framework 4xx and unexpected 5xx now
 * share the same contract).
 *
 * - Expected client errors (a 4xx statusCode on the error) keep their
 *   status and a safe message; the code is normalized to the envelope
 *   vocabulary.
 * - Unexpected server errors get a generic message (no internals leak)
 *   and are marked retryable.
 */
export function mapErrorToEnvelope(err: unknown): ErrorEnvelopeMapping {
  const candidate = err as { statusCode?: unknown; message?: unknown } | null;
  const rawStatus = candidate?.statusCode;
  const statusCode =
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 400 &&
    rawStatus <= 599
      ? rawStatus
      : 500;

  if (statusCode < 500) {
    const message =
      typeof candidate?.message === 'string' && candidate.message !== ''
        ? candidate.message
        : 'Client error';
    return {
      statusCode,
      code: STATUS_CODES[statusCode] ?? 'client_error',
      message,
      retryable: false,
    };
  }

  return {
    statusCode,
    code: 'server_error',
    message: 'Server error',
    retryable: true,
  };
}
