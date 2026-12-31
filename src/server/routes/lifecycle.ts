import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfToken } from '../auth/csrf.js';
import { SESSION_COOKIE_NAME, verifySession } from '../auth/sessions.js';
import { loadCredentialByAccountId } from '../auth/account-store.js';
import { authenticationRequiredError, csrfFailedError } from '../auth/errors.js';
import {
  collectActiveWork,
  confirmShutdown,
  releaseDrainGate,
  createDrainRequest,
  getLastSafeScreen,
  isDraining,
  reconcileDrain,
  refreshLatestDrain,
  recordViewerDetach,
  refreshDrainProof,
  saveLastSafeScreen,
} from '../lifecycle/store.js';

export interface LifecycleRoutesOptions {
  db: AppDatabase;
  sessionDeps?: SessionDeps;
  now?: () => Date;
}

function isLoopbackIp(ip: string | undefined): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/** Host-only operations: authenticated session AND a loopback origin.
 *  A remote/LAN session can view active work but cannot shut the host down. */
function requireLocalOperator(request: { ip?: string }): void {
  if (!isLoopbackIp(request.ip)) {
    const err = new Error(
      'Host-only operation requires an authenticated local operator on loopback.',
    );
    (err as Error & { statusCode?: number }).statusCode = 403;
    throw err;
  }
}

export async function lifecycleRoutes(
  server: FastifyInstance,
  options: LifecycleRoutesOptions,
): Promise<void> {
  const { db } = options;
  const guard = requireSession(db, options.sessionDeps ?? {});
  const actor = (request: { cookies: Record<string, string | undefined> }): string => {
    const v = verifySession(
      db,
      request.cookies[SESSION_COOKIE_NAME] as string,
      options.sessionDeps ?? {},
    );
    // requireSession (preHandler) already verified this session.
    if (!('session' in v)) {
      throw authenticationRequiredError();
    }
    const cred = loadCredentialByAccountId(db, v.session.accountId);
    if (!cred) {
      throw authenticationRequiredError();
    }
    return cred.username;
  };
  const csrf = (request: {
    headers: Record<string, unknown>;
    cookies: Record<string, string | undefined>;
  }): void => {
    if (
      !verifyCsrfToken(
        request.headers[CSRF_HEADER_NAME] as string | undefined,
        request.cookies[CSRF_COOKIE_NAME],
      )
    ) {
      throw csrfFailedError();
    }
  };
  const now = (): Date => options.now?.() ?? new Date();

  server.get('/api/v1/host/active-work', { preHandler: guard }, async (request) => {
    // Surface overdue uncertainty on reconnect, not only on drain reads.
    const latest = refreshLatestDrain(db, now());
    return {
      activeWork: collectActiveWork(db),
      draining: isDraining(db),
      latestDrain: latest,
      lastSafeScreen: getLastSafeScreen(db, actor(request)),
    };
  });

  server.post('/api/v1/host/drain', { preHandler: guard }, async (request, reply) => {
    csrf(request);
    requireLocalOperator(request);
    const body = request.body as { confirm?: unknown; reason?: unknown };
    if (body.confirm !== true) {
      const err = new Error(
        'Drain requires explicit confirmation (confirm: true) after reviewing active work.',
      );
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    const drain = createDrainRequest(db, {
      requestedBy: actor(request),
      reason:
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim()
          : 'launcher stop',
      now: now(),
    });
    return reply.code(201).send({ drain });
  });

  server.get('/api/v1/host/drain/:id', { preHandler: guard }, async (request) => {
    const drain = refreshDrainProof(db, Number((request.params as { id: string }).id), now());
    if (!drain) {
      const err = new Error('Drain request not found.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    return { drain };
  });

  server.post('/api/v1/host/drain/:id/reconcile', { preHandler: guard }, async (request) => {
    csrf(request);
    requireLocalOperator(request);
    const drain = reconcileDrain(db, Number((request.params as { id: string }).id), now());
    if (!drain) {
      const err = new Error('Drain request not found.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    return { drain };
  });

  server.post('/api/v1/host/drain/:id/confirm-shutdown', { preHandler: guard }, async (request) => {
    csrf(request);
    requireLocalOperator(request);
    const drain = confirmShutdown(db, Number((request.params as { id: string }).id), now());
    if (!drain) {
      const err = new Error('Drain request not found.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    return { drain };
  });

  server.post('/api/v1/host/drain/:id/release-gate', { preHandler: guard }, async (request) => {
    csrf(request);
    requireLocalOperator(request);
    const drain = releaseDrainGate(db, Number((request.params as { id: string }).id), now());
    if (!drain) {
      const err = new Error('Drain request not found.');
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    return { drain };
  });

  server.post('/api/v1/host/viewer-detach', { preHandler: guard }, async (request) => {
    // Default browser exit detaches a viewer only: no shutdown, no sign-out.
    recordViewerDetach(db, actor(request), now());
    return { detached: true };
  });

  server.put('/api/v1/host/last-safe-screen', { preHandler: guard }, async (request) => {
    csrf(request);
    const body = request.body as { screen?: unknown };
    if (typeof body.screen !== 'string' || body.screen.trim() === '' || body.screen.length > 128) {
      const err = new Error('A non-empty screen name is required.');
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    saveLastSafeScreen(db, actor(request), body.screen, now());
    return { screen: body.screen };
  });
}
