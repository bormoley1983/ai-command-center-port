import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfToken } from '../auth/csrf.js';
import { SESSION_COOKIE_NAME, verifySession } from '../auth/sessions.js';
import { loadCredentialByAccountId } from '../auth/account-store.js';
import { authenticationRequiredError, csrfFailedError } from '../auth/errors.js';
import { catalogueConflictError, invalidCatalogueError } from '../catalogue/errors.js';
import * as cat from '../catalogue/store.js';
import { withWriteTransaction } from '../db/transaction.js';

export interface CatalogueRoutesOptions {
  db: AppDatabase;
  sessionDeps?: SessionDeps;
  now?: () => Date;
}
const parseId = (raw: string): number => {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw invalidCatalogueError('Invalid id.');
  }
  return id;
};

export async function catalogueRoutes(
  server: FastifyInstance,
  options: CatalogueRoutesOptions,
): Promise<void> {
  const { db } = options;
  const guard = requireSession(db, options.sessionDeps ?? {});
  const actor = (request: FastifyRequest): string => {
    const v = verifySession(
      db,
      request.cookies[SESSION_COOKIE_NAME] as string,
      options.sessionDeps ?? {},
    );
    const cred = v.valid ? loadCredentialByAccountId(db, v.session.accountId) : undefined;
    if (!cred) {
      throw authenticationRequiredError();
    }
    return cred.username;
  };
  const csrf = (request: FastifyRequest): void => {
    if (
      !verifyCsrfToken(
        typeof request.headers[CSRF_HEADER_NAME] === 'string'
          ? (request.headers[CSRF_HEADER_NAME] as string)
          : undefined,
        request.cookies[CSRF_COOKIE_NAME],
      )
    ) {
      throw csrfFailedError();
    }
  };
  // Idempotency: check ledger before, record after. Returns cached reply or null.
  const replay = (
    request: FastifyRequest,
    fingerprint: string,
  ): { status: number; body: string } | null => {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !key || key.length > 128) {
      throw invalidCatalogueError('A valid idempotency-key header is required.');
    }
    const row = db
      .statement<{ fingerprint: string; status_code: number; body: string }>(
        'SELECT fingerprint, status_code, body FROM catalogue_idempotency WHERE actor = ? AND key = ?',
      )
      .get(actor(request), key);
    if (row) {
      if (row.fingerprint !== fingerprint) {
        throw catalogueConflictError('Idempotency key was used with a different request.');
      }
      return { status: row.status_code, body: row.body };
    }
    return null;
  };
  const record = (
    request: FastifyRequest,
    fingerprint: string,
    status: number,
    body: string,
  ): void => {
    db.statement(
      'INSERT INTO catalogue_idempotency (actor,key,fingerprint,status_code,body,created_at) VALUES (?,?,?,?,?,?)',
    ).run(
      actor(request),
      request.headers['idempotency-key'] as string,
      fingerprint,
      status,
      body,
      new Date().toISOString(),
    );
  };
  interface IdP {
    Params: { id: string };
    Body?: Record<string, unknown>;
  }
  interface Body {
    Body: Record<string, unknown>;
  }
  const mutate = async (
    request: FastifyRequest,
    reply: FastifyReply,
    fingerprint: string,
    status: number,
    run: () => unknown,
  ): Promise<unknown> => {
    csrf(request);
    // Replay check, mutation and ledger recording share one outer write
    // transaction (store mutations join it as nested participants), so a
    // committed change always has a receipt and 204 removals replay too.
    const outcome = withWriteTransaction(db, () => {
      const hit = replay(request, fingerprint);
      if (hit) {
        return { replayed: true as const, status: hit.status, body: hit.body };
      }
      const result = run();
      const body = status === 204 ? '' : JSON.stringify(result);
      record(request, fingerprint, status, body);
      return { replayed: false as const, status, body, result };
    });
    if (outcome.replayed) {
      return outcome.status === 204
        ? reply.code(204).send()
        : reply.code(outcome.status).send(outcome.body);
    }
    return outcome.status === 204
      ? reply.code(204).send()
      : reply.code(outcome.status).send(outcome.result);
  };
  server.get('/api/v1/agent-catalogue/templates', { preHandler: guard }, async () => ({
    templates: cat.listTemplates(db),
  }));
  server.get<{ Params: { id: string } }>(
    '/api/v1/agent-catalogue/templates/:id',
    { preHandler: guard },
    async (r) => ({ template: cat.getTemplateById(db, parseId(r.params.id)) }),
  );
  server.post<Body>('/api/v1/agent-catalogue/templates', { preHandler: guard }, (r, reply) =>
    mutate(r, reply, JSON.stringify(['POST', '/templates', r.body]), 201, () => ({
      template: cat.createTemplate(db, r.body as Record<string, unknown>, { now: options.now }),
    })),
  );
  server.put<IdP>('/api/v1/agent-catalogue/templates/:id', { preHandler: guard }, (r, reply) =>
    mutate(r, reply, JSON.stringify(['PUT', r.params.id, r.body]), 200, () => ({
      template: cat.updateTemplate(db, parseId(r.params.id), r.body as Record<string, unknown>, {
        now: options.now,
      }),
    })),
  );
  server.post<IdP>(
    '/api/v1/agent-catalogue/templates/:id/remove',
    { preHandler: guard },
    (r, reply) =>
      mutate(r, reply, JSON.stringify(['REMOVE_TEMPLATE', r.params.id, r.body]), 204, () => {
        cat.removeTemplate(db, parseId(r.params.id), r.body as Record<string, unknown>);
        return null;
      }),
  );
  server.get('/api/v1/agent-catalogue/assignments', { preHandler: guard }, async () => ({
    assignments: cat.listAssignments(db),
  }));
  server.post<Body>('/api/v1/agent-catalogue/assignments', { preHandler: guard }, (r, reply) =>
    mutate(r, reply, JSON.stringify(['POST', '/assignments', r.body]), 201, () => ({
      assignment: cat.createAssignment(db, r.body as Record<string, unknown>, { now: options.now }),
    })),
  );
  server.post<IdP>(
    '/api/v1/agent-catalogue/assignments/:id/transfer',
    { preHandler: guard },
    (r, reply) =>
      mutate(r, reply, JSON.stringify(['TRANSFER', r.params.id, r.body]), 200, () => ({
        assignment: cat.transferAssignment(
          db,
          parseId(r.params.id),
          r.body as Record<string, unknown>,
          { now: options.now },
        ),
      })),
  );
  server.post<IdP>(
    '/api/v1/agent-catalogue/assignments/:id/remove',
    { preHandler: guard },
    (r, reply) =>
      mutate(r, reply, JSON.stringify(['REMOVE_ASSIGNMENT', r.params.id, r.body]), 204, () => {
        cat.removeAssignment(db, parseId(r.params.id), r.body as Record<string, unknown>);
        return null;
      }),
  );
  server.get<{ Querystring: { templateId?: string; projectId?: string } }>(
    '/api/v1/agent-catalogue/effective',
    { preHandler: guard },
    async (r) => ({
      effective: cat.effectiveSettings(
        db,
        parseId(r.query.templateId ?? ''),
        parseId(r.query.projectId ?? ''),
      ),
    }),
  );
}
