/**
 * M1-5 integration routes: the production HTTP surface for aggregate
 * acceptance and F6 apply. Every route is session-guarded and every
 * mutation is CSRF-gated. The accepting actor is taken from the
 * verified session (never from the request body), and apply goes
 * through the F6 bridge (applyAggregateViaF6), never the legacy
 * IntegrationFs path.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfToken } from '../auth/csrf.js';
import { csrfFailedError } from '../auth/errors.js';
import { SESSION_COOKIE_NAME, verifySession, type SessionDeps } from '../auth/sessions.js';
import { requireSession } from './auth.js';
import { acceptAggregate } from '../integration/store.js';
import { applyAggregateViaF6 } from '../integration/f6-bridge.js';
import { getApplyBackend, type ApplyBackend } from '../workspace/apply.js';

export interface IntegrationRoutesOptions {
  db: AppDatabase;
  sessionDeps?: SessionDeps;
  privateDataDir?: string;
  /** Injectable mutation backend (tests). Production uses
   *  getApplyBackend(), which fails closed until an identity-
   *  preserving backend is demonstrated (ADR 0014). */
  applyBackend?: ApplyBackend;
}

function sessionActor(db: AppDatabase, request: FastifyRequest, sessionDeps: SessionDeps): number {
  const verification = verifySession(db, request.cookies[SESSION_COOKIE_NAME] ?? '', sessionDeps);
  if (!verification.valid) {
    throw new Error('no authenticated session');
  }
  return verification.session.accountId;
}

function requireCsrf(request: FastifyRequest): void {
  const cookie = request.cookies[CSRF_COOKIE_NAME];
  const header = request.headers[CSRF_HEADER_NAME] as string | undefined;
  if (!cookie || !header || !verifyCsrfToken(cookie, header)) {
    throw csrfFailedError();
  }
}

export async function integrationRoutes(
  server: FastifyInstance,
  options: IntegrationRoutesOptions,
): Promise<void> {
  const guard = requireSession(options.db, options.sessionDeps ?? {});

  server.post('/api/v1/integration/:id/accept', { preHandler: guard }, async (request, reply) => {
    requireCsrf(request);
    const body = request.body as {
      expectedRevision?: string;
      expectedDigest?: string;
      idempotencyKey?: string;
      runId?: number;
    };
    // runId is required: without it no run_decisions row can be
    // created, leaving an accepted aggregate the bridge refuses.
    if (typeof body.runId !== 'number') {
      return reply.code(400).send({ error: 'runId is required' });
    }
    const actor = sessionActor(options.db, request, options.sessionDeps ?? {});
    const accepted = acceptAggregate(options.db, (request.params as { id: string }).id, {
      expectedRevision: body.expectedRevision ?? '',
      expectedDigest: body.expectedDigest ?? '',
      idempotencyKey: body.idempotencyKey ?? '',
      acceptedBy: `account:${actor}`,
      runId: body.runId,
    });
    return reply.send({
      status: 'accepted',
      aggregateId: accepted.id,
      revision: accepted.revision,
      decisionId: accepted.decisionId ?? null,
    });
  });

  server.post('/api/v1/integration/:id/apply', { preHandler: guard }, async (request, reply) => {
    requireCsrf(request);
    const body = request.body as { runId?: number; projectId?: number };
    if (typeof body.runId !== 'number' || typeof body.projectId !== 'number') {
      return reply.code(400).send({ error: 'runId and projectId are required' });
    }
    const aggregateId = (request.params as { id: string }).id;
    const backend =
      options.applyBackend ??
      getApplyBackend() ??
      ((): never => {
        throw new Error(
          'no identity-preserving mutation backend is available on this runtime (ADR 0014)',
        );
      })();
    const operationId = applyAggregateViaF6(options.db, aggregateId, {
      runId: body.runId,
      projectId: body.projectId,
      backend,
      contentOptions: options.privateDataDir ? { privateDataDir: options.privateDataDir } : {},
    });
    return reply.send({ status: 'applied', aggregateId, operationId });
  });
}
