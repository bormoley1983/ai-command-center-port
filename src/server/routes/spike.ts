/**
 * Spike-only sync endpoint (F0 UI spike evidence, review item 11).
 *
 * Deterministically exercises the K4 idempotent-retry pattern from
 * docs/ui-spike-decisions.md:
 *
 * - the first attempt for a requestId records the intent and fails with a
 *   retryable 503 (simulating a lost response — the classic situation
 *   where the client cannot know whether the update landed);
 * - a retry with the same requestId + identical intent applies the update
 *   exactly once and records the result (200, applied: true);
 * - repeating the same requestId + identical intent returns the ORIGINAL
 *   result (200, applied: false, duplicate: true) — a retry resolves to a
 *   single logical update no matter how often it is repeated;
 * - reusing a requestId with a different intent is a 409 (the idempotency
 *   key is bound to one intent).
 *
 * In-memory store, no auth, no CSRF: spike-only scaffolding. F2 replaces
 * this with the real DB-backed, CSRF-protected mutation API; this
 * endpoint and the client spike component are removed together with it.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { sendError } from '../errors.js';

interface SyncIntent {
  requestId: string;
  cardId: string;
  toColumn: string;
}

/** Per-requestId spike state: the recorded intent + whether it applied. */
interface SpikeRecord {
  intent: SyncIntent;
  applied: boolean;
}

const spikeRecords = new Map<string, SpikeRecord>();

const syncBodySchema = {
  type: 'object' as const,
  required: ['requestId', 'cardId', 'toColumn'] as const,
  additionalProperties: false,
  properties: {
    requestId: { type: 'string', minLength: 1, maxLength: 128 },
    cardId: { type: 'string', minLength: 1, maxLength: 128 },
    toColumn: { type: 'string', minLength: 1, maxLength: 64 },
  },
};

export async function spikeRoutes(server: FastifyInstance): Promise<void> {
  server.post<{ Body: SyncIntent }>(
    '/api/v1/spike/sync',
    { schema: { body: syncBodySchema } },
    async (request, reply: FastifyReply) => {
      const intent = request.body;
      const record = spikeRecords.get(intent.requestId);

      if (record !== undefined) {
        // Same key, different intent: refuse rather than silently
        // mixing operations under one idempotency key.
        if (record.intent.cardId !== intent.cardId || record.intent.toColumn !== intent.toColumn) {
          return sendError(
            reply,
            409,
            'idempotency_conflict',
            'requestId is already recorded with a different intent',
          );
        }
        // Same key, same intent: return the ORIGINAL result (K4). A
        // repeated request never applies a second update — the retry
        // resolves to a single logical update.
        if (record.applied) {
          return reply.code(200).send({
            requestId: intent.requestId,
            applied: false,
            duplicate: true,
          });
        }
        // The recorded attempt failed (response lost): the retry applies
        // the update exactly once and records the result.
        record.applied = true;
        return reply.code(200).send({
          requestId: intent.requestId,
          applied: true,
          duplicate: false,
        });
      }

      // First attempt for this requestId: record the intent, then fail
      // with a retryable transient error (deterministic spike failure —
      // the client cannot know whether the update landed, which is
      // exactly the situation K4 idempotency exists for).
      spikeRecords.set(intent.requestId, { intent, applied: false });
      return sendError(
        reply,
        503,
        'transient_failure',
        'simulated transient failure — retry the same request id',
        true,
      );
    },
  );
}
