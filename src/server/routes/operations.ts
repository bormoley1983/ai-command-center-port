/** P09 operations routes (read-only): GET /api/v1/operations/active-runs.
 *  Session-guarded; malformed projectId is a typed 400. No mutations:
 *  claim/release decisions stay with their guarded accounting callers. */
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { buildActiveRunsView } from '../operations/active-runs.js';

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
}
