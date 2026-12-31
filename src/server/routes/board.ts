/**
 * Board routes (F2): the versioned JSON surface for projects, cards,
 * attempts and the event stream.
 *
 * Contract (technical specification, routes):
 * - "Expose versioned JSON routes under /api/v1 for sessions,
 *   projects/cards, ... Mutations carry an idempotency key and an
 *   expected revision. A duplicate key with identical intent returns the
 *   original result, and conflicting reuse or stale approval returns a
 *   typed 409."
 * - "The browser polls persisted events by cursor from the same origin"
 *   -> GET /api/v1/events?after={seq}&limit={n} returns ordered events
 *   and the next cursor (the run-scoped /runs/{id}/events of the spec
 *   arrives with F3 runs).
 * - "Show the Git/workspace strategy, exclusions, and capability status"
 *   -> the project detail carries the exclusions policy and the
 *   capability snapshot (probes scoped to the registered root).
 *
 * Guards (F1 machinery, reused):
 * - every route runs behind `requireSession` (typed 401 without a valid
 *   session cookie);
 * - every MUTATION is CSRF-gated (double-submit) and requires an
 *   `idempotency-key***   session record behind the cookie when needed; the actor
 *   recorded on events is the session username (the guard only decides
 *   admission).
 *
 * Errors are typed (AuthError / WorkspaceError / BoardError) and map onto
 * the standard envelope through the server error handler (installed
 * before routes — F0 ordering rule).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfToken } from '../auth/csrf.js';
import { authenticationRequiredError, csrfFailedError } from '../auth/errors.js';
import { loadCredentialByAccountId } from '../auth/account-store.js';
import { SESSION_COOKIE_NAME, verifySession, type SessionDeps } from '../auth/sessions.js';
import { requireSession } from './auth.js';
import { runIdempotent } from '../board/idempotency.js';
import { getProjectRetention, updateProjectRetention } from '../retention/settings.js';
import { previewProjectRetention } from '../retention/preview.js';
import { deleteProjectRetentionHistory } from '../retention/deletion.js';
import { listRetentionCleanupIntents } from '../retention/cleanup.js';
import {
  placeRetentionHold,
  previewRetentionSurfaces,
  purgeRetentionTombstones,
  recoverRetentionSurfaces,
  releaseRetentionHold,
  removeRetentionSurfaces,
} from '../retention/surfaces.js';
import { readEvents } from '../board/events.js';
import {
  archiveCard,
  runAutoArchive,
  getArchiveSettings,
  previewAutoArchive,
  restoreCard,
  searchArchive,
  updateArchiveSettings,
} from '../archive/store.js';
import {
  createCard,
  getCard,
  listCards,
  updateCard,
  CARD_STATUSES,
  MAX_TITLE_LENGTH,
  MAX_DETAILS_LENGTH,
  type CardStatus,
} from '../board/cards.js';
import {
  finishAttempt,
  listAttempts,
  startAttempt,
  ATTEMPT_FINISH_STATUSES,
  MAX_RESULT_SUMMARY_LENGTH,
  type AttemptFinishStatus,
} from '../board/attempts.js';
import {
  BoardError,
  cardNotFoundError,
  invalidIdError,
  projectNotFoundError,
} from '../board/errors.js';
import {
  getProject,
  listProjects,
  registerProject,
  projectCapabilitySnapshot,
  privateDataDirFor,
  MAX_ALIAS_LENGTH,
} from '../workspace/registration.js';
import { exclusionsForProject } from '../workspace/exclusions.js';
import {
  getAttention,
  getDesk,
  markViewed,
  MAX_PAGE_LIMIT,
  type AttentionReason,
} from '../board/projection.js';

/** Filesystem paths in the registration body are bounded generously. */
const MAX_PATH_LENGTH = 4096;
/** Query integer bound for the event cursor page size. */
const MAX_EVENT_LIMIT = 1000;

export interface BoardRoutesOptions {
  db: AppDatabase;
  /** Injectable session clock (tests). */
  sessionDeps?: SessionDeps;
  /** Injectable mutation clock (tests). */
  now?: () => Date;
}

interface IdParams {
  Params: { id: string };
}

interface CardUpdateBody {
  title?: string;
  details?: string;
  status?: string;
  expectedRevision: number;
}

/** The `x-csrf-token` header as a string (arrays/missing -> undefined). */
function csrfHeader(request: FastifyRequest): string | undefined {
  const value = request.headers[CSRF_HEADER_NAME];
  return typeof value === 'string' ? value : undefined;
}

/** The `idempotency-key` header as a string (arrays/missing -> undefined). */
function idempotencyKeyHeader(request: FastifyRequest): string | undefined {
  const value = request.headers['idempotency-key'];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Parse a positive-integer route id. Malformed ids never reach SQLite
 * (typed 400 instead of a binding surprise).
 */
function parseIdParam(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw invalidIdError(raw);
  }
  return id;
}

export async function boardRoutes(
  server: FastifyInstance,
  opts: BoardRoutesOptions,
): Promise<void> {
  const { db } = opts;
  const sessionDeps: SessionDeps = opts.sessionDeps ?? {};
  const guard = requireSession(db, sessionDeps);

  /**
   * The acting user: the session record behind the (already admitted)
   * cookie, re-read for the event actor. Defense in depth — an invalid
   * session here means the guard let something through; fail closed.
   */
  function actorFor(request: FastifyRequest): string {
    const token = request.cookies[SESSION_COOKIE_NAME];
    if (token === undefined) {
      throw authenticationRequiredError();
    }
    const verification = verifySession(db, token, sessionDeps);
    if (!verification.valid) {
      throw authenticationRequiredError();
    }
    const cred = loadCredentialByAccountId(db, verification.session.accountId);
    if (cred === undefined) {
      throw authenticationRequiredError();
    }
    return cred.username;
  }

  /** CSRF gate for one mutation (throws the typed 403). */
  function assertCsrf(request: FastifyRequest): void {
    if (!verifyCsrfToken(csrfHeader(request), request.cookies[CSRF_COOKIE_NAME])) {
      throw csrfFailedError();
    }
  }

  // --- GET /api/v1/projects: the registered board projects --------------
  server.get('/api/v1/projects', { preHandler: guard }, async () => {
    return { projects: listProjects(db) };
  });

  // --- POST /api/v1/projects: register a project -------------------------
  server.post<{ Body: { path: string; alias: string } }>(
    '/api/v1/projects',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['path', 'alias'] as const,
          additionalProperties: false,
          properties: {
            path: { type: 'string', minLength: 1, maxLength: MAX_PATH_LENGTH },
            alias: { type: 'string', minLength: 1, maxLength: MAX_ALIAS_LENGTH },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request) ?? '';
      const actor = actorFor(request);
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'project.register',
          intent: { path: body.path, alias: body.alias },
          apply: () =>
            registerProject(db, { path: body.path, alias: body.alias }, { actor, now: opts.now }),
        },
        { now: opts.now },
      );
      return reply
        .code(outcome.duplicate ? 200 : 201)
        .send({ project: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- GET /api/v1/projects/:id: strategy + exclusions + capabilities ----
  server.get<IdParams>('/api/v1/projects/:id', { preHandler: guard }, async (request) => {
    const id = parseIdParam(request.params.id);
    const project = getProject(db, id);
    if (project === undefined) {
      throw projectNotFoundError(id);
    }
    return {
      project,
      // The presented private-data exclusion is derived from the ACTIVE
      // database (F2 review finding 6); an in-memory database has no
      // persistent private directory.
      exclusions: exclusionsForProject(privateDataDirFor(db) ?? ':memory:'),
      capabilities: projectCapabilitySnapshot(project.rootPath),
    };
  });

  // --- GET /api/v1/cards: all cards, optionally one project --------------
  server.get<{ Querystring: { projectId?: number } }>(
    '/api/v1/cards',
    {
      preHandler: guard,
      schema: {
        querystring: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            projectId: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request) => {
      const cards = listCards(db, request.query.projectId);
      // K5 (ui-spike-decisions): the card list shows lifecycle AND the
      // latest outcome — attach each card's most recent attempt
      // (one indexed query per card; boards are small by design).
      return {
        cards: cards.map((card) => {
          const attempts = listAttempts(db, card.id);
          return {
            ...card,
            latestAttempt: attempts.length > 0 ? attempts[attempts.length - 1]! : null,
          };
        }),
      };
    },
  );

  // --- D6a archive: settings, preview, archive/restore, search ---------
  server.get<IdParams>(
    '/api/v1/projects/:id/archive-settings',
    { preHandler: guard },
    async (request) => ({ settings: getArchiveSettings(db, parseIdParam(request.params.id)) }),
  );
  server.put<{
    Body: { autoArchiveEnabled?: boolean; autoAfterDays?: number | null; expectedRevision: number };
    Params: { id: string };
  }>(
    '/api/v1/projects/:id/archive-settings',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['expectedRevision'] as const,
          additionalProperties: false,
          properties: {
            autoArchiveEnabled: { type: 'boolean' },
            autoAfterDays: { type: ['integer', 'null'], minimum: 1, maximum: 3650 },
            expectedRevision: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const id = parseIdParam(request.params.id);
      const outcome = runIdempotent(
        db,
        {
          key: idempotencyKeyHeader(request) ?? '',
          resourceType: 'project.archive-settings.update',
          intent: { projectId: id, body: request.body },
          apply: () =>
            updateArchiveSettings(db, id, request.body, {
              actor: actorFor(request),
              now: opts.now,
            }),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ settings: outcome.result, duplicate: outcome.duplicate });
    },
  );
  server.get<IdParams & { Querystring: { days?: string } }>(
    '/api/v1/projects/:id/archive-preview',
    { preHandler: guard },
    async (request) => {
      const days = request.query.days === undefined ? undefined : parseIdParam(request.query.days);
      return { preview: previewAutoArchive(db, parseIdParam(request.params.id), days) };
    },
  );
  server.post<{ Body: { expectedRevision: number }; Params: { id: string } }>(
    '/api/v1/cards/:id/archive',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['expectedRevision'] as const,
          additionalProperties: false,
          properties: { expectedRevision: { type: 'integer', minimum: 1 } },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const id = parseIdParam(request.params.id);
      const outcome = runIdempotent(
        db,
        {
          key: idempotencyKeyHeader(request) ?? '',
          resourceType: 'card.archive',
          intent: { cardId: id, body: request.body },
          apply: () =>
            archiveCard(db, id, request.body.expectedRevision, {
              actor: actorFor(request),
              now: opts.now,
            }),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ archived: outcome.result, duplicate: outcome.duplicate });
    },
  );
  server.post<{
    Body: { expectedRevision: number; archiveRevision: number; proposedArea?: string };
    Params: { id: string };
  }>(
    '/api/v1/cards/:id/restore',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['expectedRevision', 'archiveRevision'] as const,
          additionalProperties: false,
          properties: {
            expectedRevision: { type: 'integer', minimum: 1 },
            archiveRevision: { type: 'integer', minimum: 1 },
            proposedArea: { type: 'string', minLength: 1, maxLength: 64 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const id = parseIdParam(request.params.id);
      const outcome = runIdempotent(
        db,
        {
          key: idempotencyKeyHeader(request) ?? '',
          resourceType: 'card.restore',
          intent: { cardId: id, body: request.body },
          apply: () =>
            restoreCard(db, id, request.body, { actor: actorFor(request), now: opts.now }),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ restored: outcome.result, duplicate: outcome.duplicate });
    },
  );
  server.post<{ Params: { id: string } }>(
    '/api/v1/projects/:id/archive-auto-run',
    { preHandler: guard },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const id = parseIdParam(request.params.id);
      const outcome = runIdempotent(
        db,
        {
          key: idempotencyKeyHeader(request) ?? '',
          resourceType: 'project.archive-auto-run',
          intent: { projectId: id },
          apply: () => runAutoArchive(db, id, { actor: actorFor(request), now: opts.now }),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ autoArchive: outcome.result, duplicate: outcome.duplicate });
    },
  );
  server.get<{ Querystring: { projectId?: string; q?: string; limit?: string; cursor?: string } }>(
    '/api/v1/archive/search',
    { preHandler: guard },
    async (request) => {
      const q = request.query.q;
      if (q === undefined) {
        throw new BoardError(400, 'Archive search requires q.');
      }
      return {
        search: searchArchive(db, {
          projectId:
            request.query.projectId === undefined
              ? undefined
              : parseIdParam(request.query.projectId),
          query: q,
          limit: request.query.limit === undefined ? undefined : Number(request.query.limit),
          cursor: request.query.cursor,
        }),
      };
    },
  );

  // --- GET /api/v1/projects/:id/retention (F5-5 slice 2) ----------------
  // Read-only: the project's retention setting (ADR 0010 §7). Session
  // guard only — reads need no CSRF (the board's read posture).
  server.get<IdParams>('/api/v1/projects/:id/retention', { preHandler: guard }, async (request) => {
    const id = parseIdParam(request.params.id);
    return { retention: getProjectRetention(db, id) };
  });

  // --- GET /api/v1/projects/:id/retention/preview (F5-5 slice 3) --------
  // Read-only deletion preview (ADR 0010 §7b): the eligible terminal
  // scope, affected categories, excluded unresolved operations/recovery
  // artifacts with reasons, and the confirmation token bound to the
  // scope + current evidence. Session guard only — reads need no CSRF.
  server.get<IdParams>(
    '/api/v1/projects/:id/retention/preview',
    { preHandler: guard },
    async (request) => {
      const id = parseIdParam(request.params.id);
      // The server clock (opts.now) — the same clock the delete boundary
      // validates against; a preview issued on a different clock would
      // miscompute the confirmation age.
      return { preview: previewProjectRetention(db, id, opts.now) };
    },
  );

  // --- POST /api/v1/projects/:id/retention/delete (F5-5 slice 4) --------
  // The confirmed scoped deletion (ADR 0010 §7c): CSRF + idempotency
  // like every board mutation. The store revalidates the confirmation at
  // the destructive boundary INSIDE its write transaction (unknown
  // project 404, malformed token 400, stale/expired 409) and commits the
  // deletion + the durable cleanup intent + the started event atomically.
  server.post<{ Body: { token: string }; Params: { id: string } }>(
    '/api/v1/projects/:id/retention/delete',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['token'] as const,
          additionalProperties: false,
          properties: {
            token: { type: 'string', minLength: 1, maxLength: 256 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request) ?? '';
      const actor = actorFor(request);
      const id = parseIdParam(request.params.id);
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'project.retention.delete',
          intent: { projectId: id, token: request.body.token },
          apply: () =>
            deleteProjectRetentionHistory(db, id, request.body.token, {
              actor,
              now: opts.now,
            }),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ deletion: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- GET /api/v1/retention/cleanup-intents (F5-5 slice 5) --------------
  // Read-only surface for incomplete cleanup (ADR 0010 §7d): cleanup
  // intent status, attempts and last error; optionally project-scoped.
  // Session guard only — reads need no CSRF.
  server.get<{ Querystring: { projectId?: string } }>(
    '/api/v1/retention/cleanup-intents',
    { preHandler: guard },
    async (request) => {
      const raw = request.query.projectId;
      const projectId = raw === undefined ? undefined : parseIdParam(raw);
      return { intents: listRetentionCleanupIntents(db, projectId) };
    },
  );

  // --- R2 retention surfaces ---------------------------------------------
  server.get<IdParams & { Querystring: { includePrivateDrafts?: string } }>(
    '/api/v1/projects/:id/retention/surfaces/preview',
    { preHandler: guard },
    async (request) => ({
      preview: previewRetentionSurfaces(db, parseIdParam(request.params.id), opts.now, {
        includePrivateDrafts: request.query.includePrivateDrafts === 'true',
      }),
    }),
  );
  const surfaceMutation: (
    path: string,
    resourceType: string,
    schema: Record<string, unknown>,
    apply: (request: FastifyRequest, id: number) => unknown,
  ) => void = (
    path: string,
    resourceType: string,
    schema: Record<string, unknown>,
    apply: (request: FastifyRequest, id: number) => unknown,
  ) =>
    server.post<{ Body: Record<string, unknown>; Params: { id: string } }>(
      path,
      { preHandler: guard, schema: schema as never },
      async (request, reply: FastifyReply) => {
        assertCsrf(request);
        const id = parseIdParam(request.params.id);
        const outcome = runIdempotent(
          db,
          {
            key: idempotencyKeyHeader(request) ?? '',
            resourceType,
            intent: { projectId: id, body: request.body },
            apply: () => apply(request, id),
          },
          { now: opts.now },
        );
        return reply.code(200).send({ result: outcome.result, duplicate: outcome.duplicate });
      },
    );
  surfaceMutation(
    '/api/v1/projects/:id/retention/surfaces/hold',
    'project.retention.surface.hold',
    {
      body: {
        type: 'object' as const,
        required: ['surface'] as const,
        additionalProperties: false,
        properties: { surface: { type: 'string', minLength: 1, maxLength: 64 } },
      },
    },
    (req, id) =>
      placeRetentionHold(db, id, String((req.body as Record<string, unknown>).surface), {
        actor: actorFor(req),
        now: opts.now,
      }),
  );
  surfaceMutation(
    '/api/v1/projects/:id/retention/surfaces/remove',
    'project.retention.surface.remove',
    {
      body: {
        type: 'object' as const,
        required: ['token'] as const,
        additionalProperties: false,
        properties: {
          token: { type: 'string', minLength: 1, maxLength: 256 },
          includePrivateDrafts: { type: 'boolean' },
        },
      },
    },
    (req, id) =>
      removeRetentionSurfaces(db, id, String((req.body as Record<string, unknown>).token), {
        actor: actorFor(req),
        now: opts.now,
        includePrivateDrafts: (req.body as Record<string, unknown>).includePrivateDrafts === true,
      }),
  );
  surfaceMutation(
    '/api/v1/projects/:id/retention/surfaces/recover',
    'project.retention.surface.recover',
    {
      body: {
        type: 'object' as const,
        required: ['batchId'] as const,
        additionalProperties: false,
        properties: { batchId: { type: 'string', minLength: 1, maxLength: 128 } },
      },
    },
    (req, id) =>
      recoverRetentionSurfaces(db, id, String((req.body as Record<string, unknown>).batchId), {
        actor: actorFor(req),
        now: opts.now,
      }),
  );
  surfaceMutation(
    '/api/v1/projects/:id/retention/surfaces/cleanup',
    'project.retention.surface.cleanup',
    {
      body: {
        type: 'object' as const,
        required: ['permanent'] as const,
        additionalProperties: false,
        properties: { permanent: { type: 'boolean' } },
      },
    },
    (req, id) =>
      purgeRetentionTombstones(db, id, {
        actor: actorFor(req),
        now: opts.now,
        permanent: (req.body as Record<string, unknown>).permanent === true,
      }),
  );
  surfaceMutation(
    '/api/v1/projects/:id/retention/surfaces/hold-release',
    'project.retention.surface.hold-release',
    {
      body: {
        type: 'object' as const,
        required: ['holdId'] as const,
        additionalProperties: false,
        properties: { holdId: { type: 'integer', minimum: 1 } },
      },
    },
    (req, id) =>
      releaseRetentionHold(db, id, Number((req.body as Record<string, unknown>).holdId), {
        actor: actorFor(req),
        now: opts.now,
      }),
  );

  // --- PUT /api/v1/projects/:id/retention (F5-5 slice 2) -----------------
  // Mutation: CSRF + idempotency like every board mutation. The mode
  // domain is validated in the store (typed 400); 'retain' is the only
  // implemented mode — deletion stays an explicit previewed action
  // (slices 3–4) and is NOT reachable from this setting.
  server.put<{ Body: { retentionMode: string }; Params: { id: string } }>(
    '/api/v1/projects/:id/retention',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['retentionMode'] as const,
          additionalProperties: false,
          properties: {
            retentionMode: { type: 'string', minLength: 1, maxLength: 32 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request) ?? '';
      const id = parseIdParam(request.params.id);
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'project.retention.update',
          intent: { projectId: id, retentionMode: request.body.retentionMode },
          apply: () => updateProjectRetention(db, id, request.body.retentionMode),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ retention: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/projects/:id/cards: create a card --------------------
  server.post<{ Body: { title: string; details?: string }; Params: { id: string } }>(
    '/api/v1/projects/:id/cards',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['title'] as const,
          additionalProperties: false,
          properties: {
            title: { type: 'string', minLength: 1, maxLength: MAX_TITLE_LENGTH },
            details: { type: 'string', maxLength: MAX_DETAILS_LENGTH },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request) ?? '';
      const actor = actorFor(request);
      const projectId = parseIdParam(request.params.id);
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'card.create',
          intent: { projectId, title: body.title, details: body.details ?? '' },
          apply: () =>
            createCard(
              db,
              { projectId, title: body.title, details: body.details },
              { actor, now: opts.now },
            ),
        },
        { now: opts.now },
      );
      return reply
        .code(outcome.duplicate ? 200 : 201)
        .send({ card: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- GET /api/v1/cards/:id: card + attempt history ---------------------
  server.get<IdParams>('/api/v1/cards/:id', { preHandler: guard }, async (request) => {
    const id = parseIdParam(request.params.id);
    const card = getCard(db, id);
    if (card === undefined) {
      throw cardNotFoundError(id);
    }
    return { card, attempts: listAttempts(db, id) };
  });

  // --- PATCH /api/v1/cards/:id: update (expected revision) ---------------
  server.patch<{ Body: CardUpdateBody; Params: { id: string } }>(
    '/api/v1/cards/:id',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['expectedRevision'] as const,
          additionalProperties: false,
          properties: {
            title: { type: 'string', minLength: 1, maxLength: MAX_TITLE_LENGTH },
            details: { type: 'string', maxLength: MAX_DETAILS_LENGTH },
            status: { type: 'string', enum: [...CARD_STATUSES] },
            expectedRevision: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request) ?? '';
      const actor = actorFor(request);
      const cardId = parseIdParam(request.params.id);
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'card.update',
          intent: {
            cardId,
            title: body.title ?? null,
            details: body.details ?? null,
            status: body.status ?? null,
            expectedRevision: body.expectedRevision,
          },
          apply: () =>
            updateCard(
              db,
              cardId,
              {
                title: body.title,
                details: body.details,
                status: body.status as CardStatus | undefined,
                expectedRevision: body.expectedRevision,
              },
              { actor, now: opts.now },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ card: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/cards/:id/attempts: start an attempt -----------------
  server.post<IdParams>(
    '/api/v1/cards/:id/attempts',
    { preHandler: guard },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request) ?? '';
      const actor = actorFor(request);
      const cardId = parseIdParam(request.params.id);
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'attempt.start',
          intent: { cardId },
          apply: () => startAttempt(db, cardId, { actor, now: opts.now }),
        },
        { now: opts.now },
      );
      return reply
        .code(outcome.duplicate ? 200 : 201)
        .send({ attempt: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/attempts/:id/finish: finish an attempt ---------------
  server.post<{ Body: { status: string; resultSummary?: string }; Params: { id: string } }>(
    '/api/v1/attempts/:id/finish',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['status'] as const,
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: [...ATTEMPT_FINISH_STATUSES] },
            resultSummary: { type: 'string', maxLength: MAX_RESULT_SUMMARY_LENGTH },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request) ?? '';
      const actor = actorFor(request);
      const attemptId = parseIdParam(request.params.id);
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'attempt.finish',
          intent: { attemptId, status: body.status, resultSummary: body.resultSummary ?? null },
          apply: () =>
            finishAttempt(
              db,
              attemptId,
              {
                status: body.status as AttemptFinishStatus,
                resultSummary: body.resultSummary,
              },
              { actor, now: opts.now },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ attempt: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- P07 D2a/D2b projections (read-only, session-guarded) ---
  server.get<{
    Querystring: {
      projectId?: string;
      area?: string;
      assignee?: string;
      state?: string;
      pageToken?: string;
      limit?: string;
    };
  }>('/api/v1/desk', { preHandler: guard }, async (request) => {
    if (request.query.projectId === undefined) {
      throw invalidIdError('projectId');
    }
    const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
      throw invalidIdError('limit');
    }
    return getDesk(db, {
      actor: actorFor(request),
      projectId: parseIdParam(request.query.projectId),
      area: request.query.area,
      assignee: request.query.assignee,
      state: request.query.state,
      pageToken: request.query.pageToken,
      limit,
    });
  });
  server.get<{
    Querystring: { projectId?: string; reason?: string; pageToken?: string; limit?: string };
  }>('/api/v1/attention', { preHandler: guard }, async (request) => {
    const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
      throw invalidIdError('limit');
    }
    if (
      request.query.reason !== undefined &&
      !['recovery', 'approval', 'answer', 'review'].includes(request.query.reason)
    ) {
      throw invalidIdError('reason');
    }
    return getAttention(db, {
      actor: actorFor(request),
      projectId:
        request.query.projectId === undefined ? undefined : parseIdParam(request.query.projectId),
      reason: request.query.reason as AttentionReason | undefined,
      pageToken: request.query.pageToken,
      limit,
    });
  });
  server.post<{ Body: { resultRef: string } }>(
    '/api/v1/attention/viewed',
    { preHandler: guard },
    async (request) => {
      assertCsrf(request);
      if (typeof request.body?.resultRef !== 'string' || !request.body.resultRef) {
        throw invalidIdError('resultRef');
      }
      markViewed(db, actorFor(request), request.body.resultRef);
      return { ok: true };
    },
  );
  // Guarded read body: conversation/question search only via POST body (never URL/logs).
  server.post<{
    Body: { q: string; projectId?: number; reason?: string; pageToken?: string; limit?: number };
  }>(
    '/api/v1/attention/search',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['q'] as const,
          additionalProperties: false,
          properties: {
            q: { type: 'string', minLength: 1, maxLength: 200 },
            projectId: { type: 'integer', minimum: 1 },
            reason: { type: 'string', enum: ['recovery', 'approval', 'answer', 'review'] },
            pageToken: { type: 'string', minLength: 1, maxLength: 512 },
            limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT },
          },
        },
      },
    },
    async (request) => {
      return getAttention(db, {
        actor: actorFor(request),
        projectId: request.body.projectId,
        reason: request.body.reason as AttentionReason | undefined,
        pageToken: request.body.pageToken,
        limit: request.body.limit,
        text: request.body.q,
      });
    },
  );

  // --- GET /api/v1/events: cursor polling --------------------------------
  server.get<{ Querystring: { after?: number; limit?: number } }>(
    '/api/v1/events',
    {
      preHandler: guard,
      schema: {
        querystring: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            after: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 1, maximum: MAX_EVENT_LIMIT },
          },
        },
      },
    },
    async (request) => {
      return readEvents(db, {
        afterSeq: request.query.after ?? 0,
        limit: request.query.limit,
      });
    },
  );
}
