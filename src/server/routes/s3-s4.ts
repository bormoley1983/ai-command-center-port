/**
 * M2 S3/S4 application entry points: HTTP routes backed by the real
 * GitPermissionService and AssistanceService. Git operations go through
 * performGitOperation; assistance handoffs through dispatchAssistance.
 * Unsupported modes stay disabled because the services enforce them.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { performGitOperation, reconcileHeldPush } from '../git-permissions/executor.js';
import {
  GitPermissionService,
  type GitPreview,
  type GitPolicy,
} from '../git-permissions/service.js';
import {
  AssistanceService,
  type AssistanceConfig,
  type HandoffRequest,
  type LocalReceiptVerifier,
  type OutboundManifest,
} from '../routing/assistance.js';
import { dispatchAssistance } from '../routing/gated-dispatch.js';

export interface S3S4RoutesOptions {
  stateDir: string;
  gitPolicy?: GitPolicy;
  assistanceConfig?: AssistanceConfig;
  provider?: (manifest: OutboundManifest) => Promise<string>;
  deliverToLocalWorker?: (manifest: OutboundManifest, result: string) => Promise<string>;
  verifyReceipt?: LocalReceiptVerifier;
  guard?: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  /** Resolve the acting account from the session; body-supplied actor is ignored when set. */
  actorResolver?: (request: FastifyRequest) => string | undefined;
  /** Trusted repository registry: canonical worktree + policy ceiling per repoId. */
  repositoryRegistry?: import('../git-permissions/service.js').RepositoryRegistry;
  /** Authoritative budget source; re-read at decision and revalidation. */
  budgetReader?: (planSegment: string) => number | undefined;
  /** Host-drain gate: when true, assistance claims are refused. */
  drainBlocked?: () => boolean;
  /** Lifecycle store for in-flight assistance call accounting. */
  db?: import('../db/database.js').AppDatabase;
}

export function createS3S4Services(options: S3S4RoutesOptions): {
  git: GitPermissionService;
  assistance: AssistanceService;
} {
  mkdirSync(options.stateDir, { recursive: true });
  return {
    git: new GitPermissionService(
      join(options.stateDir, 'git-permissions.json'),
      options.gitPolicy ?? {
        branch: 'per-operation',
        commit: 'per-operation',
        push: 'per-operation',
      },
      options.repositoryRegistry,
    ),
    assistance: new AssistanceService(
      join(options.stateDir, 'assistance.json'),
      {
        ...(options.assistanceConfig ?? { assistanceEnabled: false }),
        ...(options.budgetReader ? { budgetReader: options.budgetReader } : {}),
      },
      options.drainBlocked,
      options.db,
    ),
  };
}

function fail(reply: FastifyReply, status: number, message: string): FastifyReply {
  return reply.status(status).send({ error: message });
}
function bodyOf(request: FastifyRequest): Record<string, unknown> {
  return (request.body ?? {}) as Record<string, unknown>;
}

export async function s3s4Routes(
  server: FastifyInstance,
  options: S3S4RoutesOptions,
): Promise<void> {
  const { git, assistance } = createS3S4Services(options);
  const preHandler = options.guard ? { preHandler: options.guard } : {};

  server.post('/api/v1/git-permissions/preview', preHandler, async (request, reply) => {
    try {
      return reply.send(git.preview(bodyOf(request).preview as GitPreview));
    } catch (e) {
      return fail(reply, 400, (e as Error).message);
    }
  });
  server.post('/api/v1/git-permissions/approve', preHandler, async (request, reply) => {
    try {
      const b = bodyOf(request);
      const resolved = options.actorResolver ? options.actorResolver(request) : undefined;
      if (options.actorResolver && !resolved) {
        return fail(reply, 400, 'session-derived actor required');
      }
      const approvedBy = resolved ?? String(b.approvedBy ?? '');
      if (!approvedBy) {
        return fail(reply, 400, 'approvedBy is required');
      }
      return reply.send(git.approve(b.previewed as never, approvedBy));
    } catch (e) {
      return fail(reply, 400, (e as Error).message);
    }
  });
  server.post('/api/v1/git-permissions/reconcile', preHandler, async (request, reply) => {
    try {
      const b = bodyOf(request);
      return reply.send({ status: reconcileHeldPush(git, String(b.binding ?? '')) });
    } catch (e) {
      return fail(reply, 409, (e as Error).message);
    }
  });
  server.post('/api/v1/git-permissions/execute', preHandler, async (request, reply) => {
    try {
      const b = bodyOf(request);
      return reply.send(
        performGitOperation(git, b.preview as GitPreview, String(b.approvalId ?? '')),
      );
    } catch (e) {
      return fail(reply, 409, (e as Error).message);
    }
  });
  server.post('/api/v1/routing/decide', preHandler, async (request, reply) => {
    if (options.assistanceConfig?.assistanceEnabled && !options.budgetReader) {
      // An enabled decision surface without an authoritative budget
      // reader would accept caller-provided budgets for invented
      // segments; require server-authorized budget before any decision.
      return fail(reply, 409, 'authoritative budget reader not configured; decisions disabled');
    }
    try {
      const req = bodyOf(request).request as HandoffRequest;
      const schedule = assistance.outageAction(req.destination, Date.now());
      if (schedule === 'not-due') {
        return reply.send({
          decision: 'paused',
          reason: 'reviewer retry not yet due for this destination',
        });
      }
      if (schedule === 'fallback-required') {
        return reply.send({
          decision: 'paused',
          reason: 'retry window exhausted; dispatch to a policy-approved fallback destination',
        });
      }
      return reply.send(assistance.decide(req));
    } catch (e) {
      return fail(reply, 400, (e as Error).message);
    }
  });
  server.post('/api/v1/routing/dispatch', preHandler, async (request, reply) => {
    if (!options.provider || !options.deliverToLocalWorker || !options.verifyReceipt) {
      return fail(reply, 503, 'assistance provider not configured; handoffs disabled');
    }
    if (options.assistanceConfig?.assistanceEnabled && !options.budgetReader) {
      return fail(reply, 409, 'authoritative budget reader not configured; dispatch disabled');
    }
    try {
      const req = assistance.validateRequest(bodyOf(request).request);
      // Server-authorized segment and budget: when an authoritative
      // reader is configured, an unknown segment or unavailable budget
      // pauses here with zero provider calls, before any reservation.
      if (options.budgetReader && options.budgetReader(req.planSegment) === undefined) {
        return reply.send({
          status: 'paused',
          reason: 'authoritative budget unavailable for plan segment',
        });
      }
      // Gate on the retry schedule before deciding, so an early poll
      // never spends a round on a bound pending handoff.
      const schedule = assistance.outageAction(req.destination, Date.now());
      if (schedule === 'not-due') {
        return reply.send({
          status: 'paused',
          reason: 'reviewer retry not yet due for this destination',
        });
      }
      if (schedule === 'fallback-required') {
        return reply.send({
          status: 'paused',
          reason: 'retry window exhausted; dispatch to a policy-approved fallback destination',
        });
      }
      // Reserve the round exactly once: reuse an existing bound pending
      // handoff (from a prior decide call), else decide here, then
      // dispatch without deciding again.
      if (!assistance.pendingMatches(req)) {
        const decision = assistance.decide(req);
        if (decision.decision !== 'approved') {
          return reply.send({ status: 'paused', reason: decision.reason });
        }
      }
      return reply.send(
        await dispatchAssistance(
          {
            assistance,
            provider: options.provider,
            deliverToLocalWorker: options.deliverToLocalWorker,
            verifyReceipt: options.verifyReceipt,
            budgetReader: options.budgetReader,
          },
          req,
          { skipDecide: true },
        ),
      );
    } catch (e) {
      return fail(reply, 409, (e as Error).message);
    }
  });
  server.post('/api/v1/routing/fallback', preHandler, async (request, reply) => {
    try {
      const destination = String(bodyOf(request).destination ?? '');
      if (!destination) {
        return fail(reply, 400, 'destination is required');
      }
      // Elapsed time and eligibility come from server-held outage and
      // grant state, never from the caller.
      return reply.send(assistance.nextReviewerActionFor(destination, Date.now()));
    } catch (e) {
      return fail(reply, 400, (e as Error).message);
    }
  });
}
