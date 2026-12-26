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
import {
  getLaunchMode,
  getPlanningIntent,
  setLaunchMode,
  supersedePlanningIntent,
  createTaskLaunch,
} from '../launch/store.js';
import type { LaunchMode } from '../launch/store.js';
import { loadProviderSettings } from '../provider/settings.js';
import { getProject } from '../workspace/registration.js';
import { buildLaunchSettingsSummary } from '../launch/settings-summary.js';
import { dispatchPlanningIntent } from '../launch/dispatcher.js';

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
                  expectedSettingsRevision:
                    typeof body.expectedSettingsRevision === 'number'
                      ? body.expectedSettingsRevision
                      : body.expectedSettingsRevision === null
                        ? null
                        : undefined,
                },
                { actor, now: opts.now },
              ),
          },
          { now: opts.now },
        );
        // Explicit Start only: dispatch the just-committed intent by ID
        // through the existing planning gates. No global sweeps, no
        // automatic scheduling. Duplicate Starts recover a still-pending
        // or claimed intent instead of skipping dispatch.
        let dispatch: unknown;
        if (!outcome.result.placementOnly && outcome.result.planningIntentId !== null) {
          if (outcome.duplicate) {
            const intent = getPlanningIntent(app, outcome.result.planningIntentId);
            if (intent !== null && (intent.state === 'pending' || intent.state === 'claimed')) {
              dispatch = await dispatchPlanningIntent(app, intent.id, { actor, now: opts.now });
            }
          } else {
            dispatch = await dispatchPlanningIntent(app, outcome.result.planningIntentId, {
              actor,
              now: opts.now,
            });
          }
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

  // Authenticated, CSRF-guarded recovery lookup: a client whose
  // response was dropped re-asks for its pending launch by
  // idempotency key in the body (never in the URL).
  server.post<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/task-launches/recovery',
    { preHandler: guard },
    async (req, reply) => {
      assertCsrf(req);
      const key = (req.body as Record<string, unknown> | undefined)?.key;
      if (typeof key !== 'string' || key === '') {
        return reply.status(400).send({
          ok: false,
          error: { code: 'launch-key-required', message: 'Body field key is required' },
        });
      }
      const row = app
        .statement<{ result: string }>(
          "SELECT result FROM idempotency_keys WHERE key = ? AND resource_type = 'task.launch'",
        )
        .get(key);
      if (row === undefined) {
        return reply.status(404).send({
          ok: false,
          error: { code: 'launch-not-found', message: 'No launch recorded for this key' },
        });
      }
      const receipt = JSON.parse(row.result) as {
        projectId?: number;
        planningIntentId?: number | null;
      };
      if (receipt.projectId !== Number(req.params.projectId)) {
        return reply.status(404).send({
          ok: false,
          error: { code: 'launch-not-found', message: 'No launch recorded for this key' },
        });
      }
      const intentRow =
        receipt.planningIntentId === undefined || receipt.planningIntentId === null
          ? undefined
          : app
              .statement<{ state: string; sent_at: string | null }>(
                'SELECT state, sent_at FROM planning_intents WHERE id = ?',
              )
              .get(receipt.planningIntentId);
      return reply.send({
        ok: true,
        data: receipt,
        planningIntentState: intentRow?.state ?? null,
        planningIntentUncertain: intentRow?.state === 'claimed' && intentRow.sent_at !== null,
      });
    },
  );

  // Dedicated continuation for a recorded launch, bound to its
  // idempotency key — independent of editable form state. Re-checks
  // current mode/settings against the frozen receipt before dispatch.
  server.post<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/task-launches/continue',
    { preHandler: guard },
    async (req, reply) => {
      assertCsrf(req);
      const key = (req.body as Record<string, unknown> | undefined)?.key;
      if (typeof key !== 'string' || key === '') {
        return reply.status(400).send({
          ok: false,
          error: { code: 'launch-key-required', message: 'Body field key is required' },
        });
      }
      const row = app
        .statement<{ result: string }>(
          "SELECT result FROM idempotency_keys WHERE key = ? AND resource_type = 'task.launch'",
        )
        .get(key);
      if (row === undefined) {
        return reply.status(404).send({
          ok: false,
          error: { code: 'launch-not-found', message: 'No launch recorded for this key' },
        });
      }
      const receipt = JSON.parse(row.result) as {
        projectId?: number;
        mode?: string;
        placementOnly?: boolean;
        planningIntentId?: number | null;
        frozenRequest?: { settingsRevision?: number | null };
      };
      if (receipt.projectId !== Number(req.params.projectId)) {
        return reply.status(404).send({
          ok: false,
          error: { code: 'launch-not-found', message: 'No launch recorded for this key' },
        });
      }
      if (
        receipt.placementOnly === true ||
        receipt.planningIntentId === null ||
        receipt.planningIntentId === undefined
      ) {
        return reply.send({ ok: true, data: receipt, dispatch: null });
      }
      const currentMode = getLaunchMode(app, Number(req.params.projectId));
      const frozenRevision = receipt.frozenRequest?.settingsRevision;
      const settingsChanged =
        typeof frozenRevision === 'number' &&
        (loadProviderSettings(app)?.revision ?? 0) !== frozenRevision;
      const modeChanged = receipt.mode !== undefined && currentMode.mode !== receipt.mode;
      const intent = getPlanningIntent(app, receipt.planningIntentId);
      if (
        (modeChanged || settingsChanged) &&
        intent !== null &&
        (intent.state === 'pending' || intent.state === 'claimed') &&
        intent.sentAt === null
      ) {
        const reason = modeChanged ? 'launch-mode-changed' : 'launch-settings-changed';
        if (
          supersedePlanningIntent(app, intent.id, { actor: actorFor(req), now: opts.now }, reason)
        ) {
          const project = getProject(app, Number(req.params.projectId));
          return reply.send({
            ok: true,
            data: receipt,
            superseded: true,
            supersededReason: reason,
            freshSettingsSummary: buildLaunchSettingsSummary({
              settings: loadProviderSettings(app),
              gitDetected: project?.gitDetected ?? false,
              requestedRoute: 'any',
            }),
            dispatch: { planningIntentId: intent.id, dispatched: false, outcome: 'superseded' },
          });
        }
      }
      if (modeChanged) {
        return reply.status(409).send({
          ok: false,
          error: {
            code: 'launch-mode-changed',
            message: 'Launch mode changed since this launch was recorded',
          },
        });
      }
      if (settingsChanged) {
        return reply.status(409).send({
          ok: false,
          error: {
            code: 'launch-settings-changed',
            message: `Provider settings changed since this launch was recorded (frozen revision ${String(frozenRevision)}, current revision ${String(loadProviderSettings(app)?.revision ?? 0)}). Reload the preview and confirm again.`,
          },
        });
      }
      if (intent === null || intent.state === 'dispatched') {
        return reply.send({
          ok: true,
          data: receipt,
          dispatch: {
            planningIntentId: receipt.planningIntentId,
            dispatched: intent?.state === 'dispatched',
          },
        });
      }
      if (intent.state === 'failed') {
        return reply.send({
          ok: true,
          data: receipt,
          planningIntentState: 'failed',
          dispatch: { planningIntentId: intent.id, dispatched: false, outcome: 'failed' },
        });
      }
      const dispatch = await dispatchPlanningIntent(app, intent.id, {
        actor: actorFor(req),
        now: opts.now,
      });
      return reply.send({ ok: true, data: receipt, dispatch });
    },
  );
}
