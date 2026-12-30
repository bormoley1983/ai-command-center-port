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
    ),
    assistance: new AssistanceService(
      join(options.stateDir, 'assistance.json'),
      options.assistanceConfig ?? { assistanceEnabled: false },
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
      const approvedBy = options.actorResolver?.(request) ?? String(b.approvedBy ?? '');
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
    try {
      return reply.send(assistance.decide(bodyOf(request).request as HandoffRequest));
    } catch (e) {
      return fail(reply, 400, (e as Error).message);
    }
  });
  server.post('/api/v1/routing/dispatch', preHandler, async (request, reply) => {
    if (!options.provider || !options.deliverToLocalWorker || !options.verifyReceipt) {
      return fail(reply, 503, 'assistance provider not configured; handoffs disabled');
    }
    try {
      const req = bodyOf(request).request as HandoffRequest;
      // Reserve the round exactly once: decide here, then dispatch
      // without deciding again.
      const decision = assistance.decide(req);
      if (decision.decision !== 'approved') {
        return reply.send({ status: 'paused', reason: decision.reason });
      }
      return reply.send(
        await dispatchAssistance(
          {
            assistance,
            provider: options.provider,
            deliverToLocalWorker: options.deliverToLocalWorker,
            verifyReceipt: options.verifyReceipt,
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
      const b = bodyOf(request);
      return reply.send(
        assistance.nextReviewerAction(
          Number(b.attempt ?? 0),
          Number(b.elapsedMs ?? 0),
          Array.isArray(b.eligibleDestinations) ? (b.eligibleDestinations as string[]) : [],
        ),
      );
    } catch (e) {
      return fail(reply, 400, (e as Error).message);
    }
  });
}
