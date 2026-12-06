/**
 * Spike sync endpoint tests (F0 review item 11): the K4 idempotent-retry
 * state machine — first attempt fails retryably, the retry with the SAME
 * requestId applies exactly once, repeats return the original result
 * (single logical update), and key reuse with a different intent is a 409.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../../src/server/index.js';

let server: FastifyInstance;

beforeAll(async () => {
  server = await createServer({ clientDir: null, db: null });
  await server.ready();
});

afterAll(async () => {
  await server.close();
});

interface SyncResponse {
  requestId?: string;
  applied?: boolean;
  duplicate?: boolean;
  code?: string;
  message?: string;
  correlationId?: string;
  retryable?: boolean;
}

async function postSync(
  body: Record<string, unknown>,
): Promise<{ status: number; json: SyncResponse }> {
  const response = await server.inject({
    method: 'POST',
    url: '/api/v1/spike/sync',
    payload: body,
  });
  return { status: response.statusCode, json: response.json() as SyncResponse };
}

describe('POST /api/v1/spike/sync (K4 idempotent retry)', () => {
  it('fails the first attempt with a retryable transient envelope', async () => {
    const requestId = randomUUID();
    const { status, json } = await postSync({ requestId, cardId: 'card-1', toColumn: 'Done' });
    expect(status).toBe(503);
    expect(json).toMatchObject({
      code: 'transient_failure',
      retryable: true,
      correlationId: expect.any(String),
    });
    expect(typeof json.message).toBe('string');
  });

  it('applies exactly once on retry with the same requestId, and repeats return the original result', async () => {
    const requestId = randomUUID();
    const intent = { requestId, cardId: 'card-1', toColumn: 'Done' };

    // First attempt: recorded + failed (response lost).
    const first = await postSync(intent);
    expect(first.status).toBe(503);

    // Retry with the SAME requestId: applies the update exactly once.
    const retry = await postSync(intent);
    expect(retry.status).toBe(200);
    expect(retry.json).toMatchObject({ requestId, applied: true, duplicate: false });

    // Repeats return the ORIGINAL result — never a second update.
    const repeat1 = await postSync(intent);
    expect(repeat1.status).toBe(200);
    expect(repeat1.json).toMatchObject({ requestId, applied: false, duplicate: true });
    const repeat2 = await postSync(intent);
    expect(repeat2.status).toBe(200);
    expect(repeat2.json).toMatchObject({ requestId, applied: false, duplicate: true });
  });

  it('refuses key reuse with a different intent (409)', async () => {
    const requestId = randomUUID();
    const first = await postSync({ requestId, cardId: 'card-1', toColumn: 'Done' });
    expect(first.status).toBe(503);

    // Same requestId, DIFFERENT intent: conflict, not a silent mix.
    const conflict = await postSync({ requestId, cardId: 'card-2', toColumn: 'Done' });
    expect(conflict.status).toBe(409);
    expect(conflict.json).toMatchObject({
      code: 'idempotency_conflict',
      correlationId: expect.any(String),
      retryable: false,
    });

    // The original intent is untouched: its retry still applies once.
    const retry = await postSync({ requestId, cardId: 'card-1', toColumn: 'Done' });
    expect(retry.status).toBe(200);
    expect(retry.json).toMatchObject({ applied: true, duplicate: false });
  });

  it('rejects invalid bodies with the typed 400 envelope', async () => {
    const missing = await postSync({ requestId: randomUUID() });
    expect(missing.status).toBe(400);
    expect(missing.json.code).toBe('bad_request');

    const emptyId = await postSync({ requestId: '', cardId: 'card-1', toColumn: 'Done' });
    expect(emptyId.status).toBe(400);

    // Fastify 5 strips unknown body properties during schema compilation
    // (additionalProperties: false does not reject them), so an extra
    // property never reaches the handler and does not change routing;
    // pin the observed framework behavior.
    const extra = await postSync({
      requestId: randomUUID(),
      cardId: 'card-1',
      toColumn: 'Done',
      unexpected: true,
    });
    expect(extra.status).toBe(503);
    expect(extra.json.code).toBe('transient_failure');
  });

  it('keeps distinct requestIds independent', async () => {
    const idA = randomUUID();
    const idB = randomUUID();
    const a1 = await postSync({ requestId: idA, cardId: 'card-1', toColumn: 'Done' });
    const b1 = await postSync({ requestId: idB, cardId: 'card-1', toColumn: 'Done' });
    expect(a1.status).toBe(503);
    expect(b1.status).toBe(503);

    const a2 = await postSync({ requestId: idA, cardId: 'card-1', toColumn: 'Done' });
    expect(a2.status).toBe(200);
    expect(a2.json).toMatchObject({ applied: true });

    // idB still has its own first-attempt state: its retry applies too.
    const b2 = await postSync({ requestId: idB, cardId: 'card-1', toColumn: 'Done' });
    expect(b2.status).toBe(200);
    expect(b2.json).toMatchObject({ applied: true });
  });
});
