/** P09 operations routes (read-only): GET /api/v1/operations/active-runs.
 *  Session-guarded; malformed projectId is a typed 400. No mutations:
 *  claim/release decisions stay with their guarded accounting callers. */
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { buildActiveRunsView } from '../operations/active-runs.js';
import { getCapacityStatus, productionElapsedMs } from '../operations/capacity.js';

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
      { now: options.now, elapsedMs: () => productionElapsedMs() },
    );
  });
}
