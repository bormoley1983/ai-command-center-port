/**
 * F6-5 recovery view route (read-only).
 *
 *   GET /api/v1/recovery[?projectId=<number>] — recovery status,
 *   per-path recorded evidence, held reservations and pending
 *   approvals, derived from durable state.
 *
 * Session-guarded; a malformed projectId is a typed 400. No mutating
 * route exists on this surface: recovery actions stay on their
 * existing guarded endpoints (resume / approval / resolution), which
 * keep their version, idempotency and policy rechecks.
 */
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { buildRecoveryView } from '../workspace/recovery-view.js';

/** The typed 400 the F0 error contract maps for a malformed filter. */
export class RecoveryFilterError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'RecoveryFilterError';
  }
}

export interface RecoveryRoutesOptions {
  db: AppDatabase;
  sessionDeps?: SessionDeps;
  now?: () => Date;
}

export async function recoveryRoutes(
  server: FastifyInstance,
  options: RecoveryRoutesOptions,
): Promise<void> {
  const guard = requireSession(options.db, options.sessionDeps);
  server.get<{ Querystring: { projectId?: string } }>(
    '/api/v1/recovery',
    { preHandler: guard },
    async (request) => {
      const raw = request.query.projectId;
      let projectId: number | undefined;
      if (raw !== undefined) {
        if (!/^\d+$/.test(raw)) {
          throw new RecoveryFilterError('projectId must be a non-negative integer.');
        }
        projectId = Number(raw);
      }
      return buildRecoveryView(options.db, { projectId, now: options.now });
    },
  );
}
