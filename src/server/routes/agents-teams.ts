import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfToken } from '../auth/csrf.js';
import { SESSION_COOKIE_NAME, verifySession } from '../auth/sessions.js';
import { loadCredentialByAccountId } from '../auth/account-store.js';
import { authenticationRequiredError, csrfFailedError } from '../auth/errors.js';
import { withWriteTransaction } from '../db/transaction.js';
import * as d from '../agents-teams/domain.js';

export interface AgentsTeamsRoutesOptions {
  db: AppDatabase;
  sessionDeps?: SessionDeps;
}
function bad(msg: string): Error {
  const e = new Error(msg) as Error & { statusCode: number; code: string };
  e.statusCode = 422;
  e.code = 'agents-teams-invalid';
  return e;
}
function conflict(msg: string): Error {
  const e = new Error(msg) as Error & { statusCode: number; code: string };
  e.statusCode = 409;
  e.code = 'agents-teams-conflict';
  return e;
}
function bodyObject(req: FastifyRequest): Record<string, unknown> {
  if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) {
    throw bad('Request body must be a JSON object.');
  }
  return req.body as Record<string, unknown>;
}

export async function agentsTeamsRoutes(
  server: FastifyInstance,
  options: AgentsTeamsRoutesOptions,
): Promise<void> {
  const { db } = options;
  const guard = requireSession(db, options.sessionDeps);
  const actor = (req: FastifyRequest): string => {
    const v = verifySession(db, req.cookies[SESSION_COOKIE_NAME] as string, options.sessionDeps);
    const cred = v.valid ? loadCredentialByAccountId(db, v.session.accountId) : undefined;
    if (!cred) {
      throw authenticationRequiredError();
    }
    return cred.username;
  };
  const csrf = (req: FastifyRequest): void => {
    if (
      !verifyCsrfToken(
        typeof req.headers[CSRF_HEADER_NAME] === 'string'
          ? (req.headers[CSRF_HEADER_NAME] as string)
          : undefined,
        req.cookies[CSRF_COOKIE_NAME],
      )
    ) {
      throw csrfFailedError();
    }
  };
  server.get('/api/v1/agents-teams/handoffs', { preHandler: guard }, () => {
    const rows = db
      .statement<Record<string, unknown>>('SELECT * FROM agents_teams_handoffs ORDER BY id')
      .all();
    return { handoffs: rows };
  });
  server.post('/api/v1/agents-teams/guidance/preview', { preHandler: guard }, (req) => {
    csrf(req);
    const b = bodyObject(req);
    if (typeof b.template !== 'string') {
      throw bad('template must be a string.');
    }
    if (typeof b.card !== 'object' || b.card === null || Array.isArray(b.card)) {
      throw bad('card must be a JSON object.');
    }
    return d.previewGuidance(b as never);
  });
  server.post('/api/v1/agents-teams/team/preview', { preHandler: guard }, (req) => {
    csrf(req);
    const b = bodyObject(req);
    const modes: d.TeamMode[] = [
      'solo',
      'quota-based',
      'parallel-analysis',
      'ordered-handoff',
      'bounded-alternating',
      'independent-review',
    ];
    if (typeof b.mode !== 'string' || !modes.includes(b.mode as d.TeamMode)) {
      throw bad('mode must be a supported team mode.');
    }
    const mode = b.mode as d.TeamMode;
    const check = d.rejectUnsupportedTeam(mode, {
      reviewer: (b.reviewer ?? null) as string | null,
    });
    if (!check.ok) {
      throw bad(check.reason!);
    }
    return d.previewTeam(mode, {
      worker: b.worker as string | undefined,
      reviewer: (b.reviewer ?? null) as string | null,
      requestedAccess: b.requestedAccess as string[] | undefined,
      effectiveAccess: b.effectiveAccess as string[] | undefined,
    });
  });
  server.post('/api/v1/agents-teams/interchange/validate', { preHandler: guard }, (req) => {
    csrf(req);
    const b = bodyObject(req);
    if (typeof b.raw !== 'string') {
      throw bad('raw must be a string.');
    }
    const res = d.validateExport(b.raw);
    if (!res.ok) {
      throw bad(res.reason!);
    }
    return res.preview;
  });
  server.post('/api/v1/agents-teams/quota/decide', { preHandler: guard }, (req) => {
    csrf(req);
    const b = bodyObject(req);
    if (typeof b.assistanceEnabled !== 'boolean') {
      throw bad('assistanceEnabled must be a boolean.');
    }
    return d.decideQuotaExhaustion(b as never);
  });
  server.post('/api/v1/agents-teams/handoffs', { preHandler: guard }, (req, reply) => {
    csrf(req);
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key) {
      throw bad('idempotency-key required');
    }
    const b = bodyObject(req);
    const fingerprint = JSON.stringify(b);
    // Server-authoritative recipient state: eligibility is loaded from
    // agent_assignments (joined to agent_templates), never from a
    // client-supplied agents list.
    const recipientId = Number(b.recipientId);
    if (!Number.isSafeInteger(recipientId) || recipientId <= 0) {
      throw bad('recipientId must be a positive integer assignment id.');
    }
    if (typeof b.projectId !== 'string' || !b.projectId) {
      throw bad('projectId must be a non-empty string.');
    }
    const targetRevision = b.targetRevision === undefined ? 0 : Number(b.targetRevision);
    const currentRevision = b.currentRevision === undefined ? 0 : Number(b.currentRevision);
    if (
      !Number.isSafeInteger(targetRevision) ||
      targetRevision < 0 ||
      !Number.isSafeInteger(currentRevision) ||
      currentRevision < 0
    ) {
      throw bad('targetRevision and currentRevision must be non-negative integers.');
    }
    const mode = b.mode === undefined ? 'saved' : b.mode;
    if (mode !== 'saved' && mode !== 'started') {
      throw bad("mode must be 'saved' or 'started'.");
    }
    const rows = db
      .statement<{ id: number; project_id: number; enabled: number }>(
        'SELECT a.id, a.project_id, a.enabled FROM agent_assignments a JOIN agent_templates t ON t.id = a.template_id',
      )
      .all();
    const agents: d.AgentRef[] = rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      archived: r.enabled !== 1,
      liveTasks: 0,
      access: [],
    }));
    // Validate before the idempotency transaction so a persisted failure
    // reason is not rolled back when the handler rejects.
    const check = d.validateHandoff({
      recipientId: String(recipientId),
      agents,
      targetRevision,
      currentRevision,
      projectId: b.projectId,
    });
    if (!check.ok) {
      db.statement(
        'INSERT INTO agents_teams_handoffs (source_card, recipient_id, project_id, brief, status, failure_reason, actor, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
      ).run(
        String(b.sourceCard ?? ''),
        String(recipientId),
        String(b.projectId),
        String(b.brief ?? ''),
        'failed',
        check.reason ?? 'invalid-handoff',
        actor(req),
        new Date().toISOString(),
        new Date().toISOString(),
      );
      throw bad(check.reason ?? 'invalid-handoff');
    }
    return withWriteTransaction(db, () => {
      const hit = db
        .statement<{ fingerprint: string; status_code: number; body: string }>(
          'SELECT fingerprint, status_code, body FROM agents_teams_idempotency WHERE actor=? AND key=?',
        )
        .get(actor(req), key);
      if (hit) {
        if (hit.fingerprint !== fingerprint) {
          throw conflict('Idempotency key was used with a different request.');
        }
        reply.status(hit.status_code);
        return JSON.parse(hit.body);
      }
      const info = db
        .statement(
          'INSERT INTO agents_teams_handoffs (source_card, recipient_id, project_id, brief, status, actor, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
        )
        .run(
          String(b.sourceCard ?? ''),
          String(recipientId),
          String(b.projectId),
          String(b.brief ?? ''),
          mode as string,
          actor(req),
          new Date().toISOString(),
          new Date().toISOString(),
        );
      const body = { id: Number(info.lastInsertRowid), status: mode };
      db.statement(
        'INSERT INTO agents_teams_idempotency (actor,key,fingerprint,status_code,body,created_at) VALUES (?,?,?,?,?,?)',
      ).run(actor(req), key, fingerprint, 201, JSON.stringify(body), new Date().toISOString());
      reply.status(201);
      return body;
    });
  });
}
