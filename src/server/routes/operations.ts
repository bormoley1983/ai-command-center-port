/** P09 operations routes (read-only): GET /api/v1/operations/active-runs.
 *  Session-guarded; malformed projectId is a typed 400. No mutations:
 *  claim/release decisions stay with their guarded accounting callers. */
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { buildActiveRunsView } from '../operations/active-runs.js';
import { getCapacityStatus } from '../operations/capacity.js';
import {
  clearQueue,
  CoordinatorActionError,
  recheckRun,
  removeQueueItems,
  stopRun,
} from '../operations/coordinator-actions.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfToken } from '../auth/csrf.js';
import { csrfFailedError } from '../auth/errors.js';
import { runIdempotent } from '../board/idempotency.js';
import type { FastifyReply, FastifyRequest } from 'fastify';

export class OperationsFilterError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'OperationsFilterError';
  }
}

export interface OperationsRoutesOptions {
  db: AppDatabase;
  sessionDeps?: SessionDeps;
  now?: () => Date;
}

export async function operationsRoutes(
  server: FastifyInstance,
  options: OperationsRoutesOptions,
): Promise<void> {
  const guard = requireSession(options.db, options.sessionDeps);
  function assertCsrf(request: FastifyRequest): void {
    if (
      !verifyCsrfToken(
        request.headers[CSRF_HEADER_NAME] as string | undefined,
        request.cookies[CSRF_COOKIE_NAME],
      )
    ) {
      throw csrfFailedError();
    }
  }
  function mutation<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    resourceType: string,
    intent: unknown,
    apply: () => T,
  ): unknown {
    assertCsrf(request);
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || key === '') {
      return reply
        .status(400)
        .send({
          ok: false,
          error: {
            code: 'idempotency-key-required',
            message: 'Idempotency-Key header is required',
          },
        });
    }
    try {
      const { result } = runIdempotent(
        options.db,
        { key, resourceType, intent, apply },
        { now: options.now },
      );
      return reply.send({ ok: true, data: result });
    } catch (error) {
      if (error instanceof CoordinatorActionError) {
        return reply
          .status(error.statusCode)
          .send({ ok: false, error: { code: 'coordinator-action', message: error.message } });
      }
      throw error;
    }
  }
  const expected = (
    body: Record<string, unknown>,
  ): { expectedReservationId?: number; expectedOwnerPid?: number } => ({
    ...(typeof body.expectedReservationId === 'number'
      ? { expectedReservationId: body.expectedReservationId }
      : {}),
    ...(typeof body.expectedOwnerPid === 'number'
      ? { expectedOwnerPid: body.expectedOwnerPid }
      : {}),
  });
  server.post<{ Params: { runId: string } }>(
    '/api/v1/operations/runs/:runId/stop',
    { preHandler: guard },
    async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      return mutation(
        request,
        reply,
        'coordinator.stop',
        { runId: request.params.runId, ...body },
        () =>
          stopRun(options.db, Number(request.params.runId), {
            ...expected(body),
            now: options.now,
          }),
      );
    },
  );
  server.post<{ Params: { runId: string } }>(
    '/api/v1/operations/runs/:runId/recheck',
    { preHandler: guard },
    async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      return mutation(
        request,
        reply,
        'coordinator.recheck',
        { runId: request.params.runId, ...body },
        () =>
          recheckRun(options.db, Number(request.params.runId), {
            ...expected(body),
            now: options.now,
          }),
      );
    },
  );
  server.post('/api/v1/operations/queue/remove', { preHandler: guard }, async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const ids = Array.isArray(body.ledgerIds)
      ? body.ledgerIds.filter((v): v is number => typeof v === 'number')
      : [];
    if (ids.length === 0) {
      return reply
        .status(400)
        .send({
          ok: false,
          error: {
            code: 'invalid-ledger-ids',
            message: 'ledgerIds must be a non-empty number array',
          },
        });
    }
    return mutation(request, reply, 'coordinator.queue-remove', { ledgerIds: ids }, () =>
      removeQueueItems(options.db, ids, { now: options.now }),
    );
  });
  server.post('/api/v1/operations/queue/clear', { preHandler: guard }, async (request, reply) => {
    return mutation(request, reply, 'coordinator.queue-clear', {}, () =>
      clearQueue(options.db, { now: options.now }),
    );
  });
  server.get<{ Querystring: { projectId?: string } }>(
    '/api/v1/operations/active-runs',
    { preHandler: guard },
    async (request) => {
      const raw = request.query.projectId;
      let projectId: number | undefined;
      if (raw !== undefined) {
        if (!/^\d+$/.test(raw)) {
          throw new OperationsFilterError('projectId must be a non-negative integer.');
        }
        projectId = Number(raw);
      }
      return buildActiveRunsView(options.db, { projectId, now: options.now });
    },
  );
  server.get<{
    Querystring: { projectId?: string; taskId?: string; planId?: string; parentId?: string };
  }>('/api/v1/operations/capacity', { preHandler: guard }, async (request) => {
    const key = (v: string | undefined, prefix: string): string | undefined => {
      if (v === undefined) {
        return undefined;
      }
      if (!/^\d+$/.test(v)) {
        throw new OperationsFilterError(`${prefix} must be a non-negative integer.`);
      }
      return `${prefix}:${v}`;
    };
    return getCapacityStatus(
      options.db,
      {
        projectKey: key(request.query.projectId, 'project'),
        taskKey: key(request.query.taskId, 'task'),
        planKey: key(request.query.planId, 'plan'),
        parentKey: key(request.query.parentId, 'parent'),
      },
      { now: options.now },
    );
  });
}
