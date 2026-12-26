/**
 * Launch routes (P02). Session-guarded like the board; mutations are
 * CSRF-gated and go through runIdempotent so a lost response + retry
 * returns the stored receipt — exactly one card/run/planning request.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import type { SessionDeps } from '../auth/sessions.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfToken } from '../auth/csrf.js';
import { SESSION_COOKIE_NAME, verifySession } from '../auth/sessions.js';
import { loadCredentialByAccountId } from '../auth/account-store.js';
import { csrfFailedError } from '../auth/errors.js';
import { requireSession } from './auth.js';
import { runIdempotent } from '../board/idempotency.js';
import { LaunchError } from '../launch/errors.js';
import { getLaunchMode, setLaunchMode, createTaskLaunch } from '../launch/store.js';
import type { LaunchMode } from '../launch/store.js';
import { loadProviderSettings } from '../provider/settings.js';
import { getProject } from '../workspace/registration.js';
import { buildLaunchSettingsSummary } from '../launch/settings-summary.js';
import { dispatchNextPlanningIntent } from '../launch/dispatcher.js';

export async function launchRoutes(
  server: FastifyInstance,
  opts: { db: AppDatabase; sessionDeps?: SessionDeps; now?: () => Date },
): Promise<void> {
  const app = opts.db;
  const sessionDeps: SessionDeps = opts.sessionDeps ?? {};
  const guard = requireSession(app, sessionDeps);

  function actorFor(request: FastifyRequest): string {
    // The requireSession preHandler has already authenticated the request;
    // resolve the actor from its session credential.
    // The requireSession preHandler has already validated the session and
    // the account's credential exists for any authenticated session.
    const token = request.cookies[SESSION_COOKIE_NAME] as string;
    const verification = verifySession(app, token, sessionDeps);
    if (!verification.valid) {
      throw new Error('session required');
    }
    return loadCredentialByAccountId(app, verification.session.accountId)!.username;
  }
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
  function launchErrorReply(
    err: unknown,
    reply: { status(code: number): { send(body: unknown): unknown } },
  ): unknown {
    if (err instanceof LaunchError) {
      return reply
        .status(err.statusCode)
        .send({ ok: false, error: { code: 'launch-error', message: err.message } });
    }
    throw err;
  }

  server.get<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/launch-mode',
    { preHandler: guard },
    async (req, reply) => {
      try {
        return reply.send({ ok: true, data: getLaunchMode(app, Number(req.params.projectId)) });
      } catch (err) {
        return launchErrorReply(err, reply as never);
      }
    },
  );

  server.put<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/launch-mode',
    { preHandler: guard },
    async (req, reply) => {
      assertCsrf(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const key =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;
      if (!key) {
        return reply.status(400).send({
          ok: false,
          error: {
            code: 'idempotency-key-required',
            message: 'Idempotency-Key header is required',
          },
        });
      }
      if (body.mode !== 'manual' && body.mode !== 'yolo') {
        return reply.status(400).send({
          ok: false,
          error: { code: 'invalid-mode', message: "mode must be 'manual' or 'yolo'" },
        });
      }
      if (typeof body.expectedRevision !== 'number') {
        return reply.status(400).send({
          ok: false,
          error: { code: 'invalid-revision', message: 'expectedRevision is required' },
        });
      }
      const actor = actorFor(req);
      try {
        const outcome = runIdempotent(
          app,
          {
            key,
            resourceType: 'launch.mode-switch',
            intent: {
              actor,
              projectId: Number(req.params.projectId),
              mode: body.mode,
              expectedRevision: body.expectedRevision,
            },
            apply: () =>
              setLaunchMode(
                app,
                Number(req.params.projectId),
                {
                  mode: body.mode as LaunchMode,
                  expectedRevision: body.expectedRevision as number,
                },
                { actor, now: opts.now },
              ),
          },
          { now: opts.now },
        );
        return reply
          .code(outcome.duplicate ? 200 : 201)
          .send({ ok: true, data: outcome.result, duplicate: outcome.duplicate });
      } catch (err) {
        return launchErrorReply(err, reply as never);
      }
    },
  );

  server.get<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/launch-settings-summary',
    { preHandler: guard },
    async (req, reply) => {
      const project = getProject(app, Number(req.params.projectId));
      if (project === undefined) {
        return reply.status(404).send({
          ok: false,
          error: {
            code: 'project-not-found',
            message: `Project ${req.params.projectId} not found`,
          },
        });
      }
      const route =
        (req.query as Record<string, unknown>).route === 'local-only'
          ? ('local-only' as const)
          : ('any' as const);
      return reply.send({
        ok: true,
        data: buildLaunchSettingsSummary({
          settings: loadProviderSettings(app),
          gitDetected: project.gitDetected,
          requestedRoute: route,
        }),
      });
    },
  );

  server.post<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/task-launches',
    { preHandler: guard },
    async (req, reply) => {
      assertCsrf(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const key =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;
      if (!key) {
        return reply.status(400).send({
          ok: false,
          error: {
            code: 'idempotency-key-required',
            message: 'Idempotency-Key header is required',
          },
        });
      }
      const actor = actorFor(req);
      try {
        const outcome = runIdempotent(
          app,
          {
            key,
            resourceType: 'task.launch',
            // Bind the key to actor + project + normalized intent so the
            // same key at a different project URL is a 409, never a
            // replay of another project's receipt.
            intent: { actor, projectId: Number(req.params.projectId), body },
            apply: () =>
              createTaskLaunch(
                app,
                Number(req.params.projectId),
                {
                  cardId: typeof body.cardId === 'number' ? body.cardId : undefined,
                  expectedCardRevision:
                    typeof body.expectedCardRevision === 'number'
                      ? body.expectedCardRevision
                      : undefined,
                  title: typeof body.title === 'string' ? body.title : undefined,
                  details: typeof body.details === 'string' ? body.details : undefined,
                  goal: typeof body.goal === 'string' ? body.goal : '',
                  inQueue: body.inQueue === true,
                  startPlanning: body.startPlanning === true,
                  expectedModeRevision:
                    typeof body.expectedModeRevision === 'number' ? body.expectedModeRevision : -1,
                  requestedRoute: body.requestedRoute === 'local-only' ? 'local-only' : 'any',
                },
                { actor, now: opts.now },
              ),
          },
          { now: opts.now },
        );
        // Explicit Start only: dispatch the just-committed intent through
        // the existing planning gates. No automatic scheduling.
        let dispatch: unknown;
        if (
          !outcome.duplicate &&
          !outcome.result.placementOnly &&
          outcome.result.planningIntentId !== null
        ) {
          dispatch = await dispatchNextPlanningIntent(app, { actor, now: opts.now });
        }
        return reply.code(outcome.duplicate ? 200 : 201).send({
          ok: true,
          data: outcome.result,
          duplicate: outcome.duplicate,
          ...(dispatch !== undefined ? { dispatch } : {}),
        });
      } catch (err) {
        return launchErrorReply(err, reply as never);
      }
    },
  );
}
