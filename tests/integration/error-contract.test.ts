/**
 * Error contract tests (F0 review item 6).
 *
 * Verifies:
 * - rejected requests never enter route processing and emit no
 *   duplicate-reply warning (the FST_ERR_REP_ALREADY_SENT CI failure);
 * - the envelope's correlationId IS the request id seen in logs, echoed
 *   as x-request-id;
 * - unknown API routes get the typed 404 envelope with AND without a
 *   client build;
 * - controlled 4xx (method not allowed, deliberate status) and 5xx
 *   (throwing route) map to the shared envelope, with server errors
 *   logged under the same correlation id.
 */
import { describe, it, expect, afterEach } from 'vitest';
import pino from 'pino';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { createServer } from '../../src/server/index.js';

let server: FastifyInstance | undefined;
let dir: string | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

/** Pino instance whose JSON lines are collected for assertions. */
function collectingLogger(level = 'info'): {
  logger: FastifyBaseLogger;
  lines: Array<Record<string, unknown>>;
} {
  const lines: Array<Record<string, unknown>> = [];
  const stream = {
    write(line: string): boolean {
      try {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Non-JSON output would be a logger bug; ignore for assertions.
      }
      return true;
    },
  };
  const logger = pino({ level }, stream) as unknown as FastifyBaseLogger;
  return { logger, lines };
}

async function build(options?: Parameters<typeof createServer>[0]): Promise<FastifyInstance> {
  // F0 tests exercise the pre-auth server surface; auth routes are opt-in
  // (createServer's default opens config.dbPath, which these tests must
  // not touch). F1 wiring is covered by tests/integration/server-auth.test.ts.
  server = await createServer({ db: null, ...options });
  return server;
}

describe('rejected requests terminate the request lifecycle', () => {
  it('never reaches route processing and logs no duplicate-reply error (Host)', async () => {
    const { logger, lines } = collectingLogger();
    const s = await build({ loggerInstance: logger, clientDir: null });

    let laterHookRan = false;
    // Hooks registered after the Host/Origin hook: they only run if the
    // rejection did NOT stop the lifecycle (the pre-fix behavior let the
    // request continue into the route handler).
    s.addHook('onRequest', async () => {
      laterHookRan = true;
    });
    s.addHook('preHandler', async () => {
      laterHookRan = true;
    });

    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'evil.example.com' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'invalid_host', retryable: false });
    expect(laterHookRan).toBe(false);

    const dumped = JSON.stringify(lines);
    expect(dumped).not.toContain('FST_ERR_REP_ALREADY_SENT');
    expect(dumped).not.toContain('already been sent');
  });

  it('never reaches route processing and logs no duplicate-reply error (Origin)', async () => {
    const { logger, lines } = collectingLogger();
    const s = await build({ loggerInstance: logger, clientDir: null });

    let laterHookRan = false;
    s.addHook('preHandler', async () => {
      laterHookRan = true;
    });

    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'localhost:3000', origin: 'http://evil.example.com' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'invalid_origin', retryable: false });
    expect(laterHookRan).toBe(false);
    expect(JSON.stringify(lines)).not.toContain('FST_ERR_REP_ALREADY_SENT');
  });

  it('uses the request id as correlationId, echoed as x-request-id and present in logs', async () => {
    const { logger, lines } = collectingLogger();
    const s = await build({ loggerInstance: logger, clientDir: null });

    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'evil.example.com' },
    });
    const body = res.json() as { correlationId: string };
    expect(typeof body.correlationId).toBe('string');
    expect(res.headers['x-request-id']).toBe(body.correlationId);

    // The same identifier appears on the request-scoped log lines
    // (Fastify binds the request id under the reqId log label).
    const loggedIds = lines
      .map((l) => l.reqId)
      .filter((id): id is string => typeof id === 'string');
    expect(loggedIds).toContain(body.correlationId);
  });
});

describe('typed 404 independent of static serving', () => {
  it('unknown API route gets the typed envelope with no client build', async () => {
    const s = await build({ clientDir: null });
    const res = await s.inject({ method: 'GET', url: '/api/v1/unknown' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      code: 'not_found',
      correlationId: expect.any(String),
      retryable: false,
    });
  });

  it('unknown API route gets the typed envelope (not the shell) with a client build', async () => {
    dir = mkdtempSync(join(tmpdir(), 'acc-error-contract-'));
    const clientDir = join(dir, 'client');
    mkdirSync(clientDir, { recursive: true });
    writeFileSync(
      join(clientDir, 'index.html'),
      '<!doctype html><html><body><div id="root"></div></body></html>',
    );
    const s = await build({ clientDir });

    const res = await s.inject({ method: 'GET', url: '/api/v1/unknown' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found', retryable: false });

    // Navigation routes still receive the app shell.
    const nav = await s.inject({ method: 'GET', url: '/some/page' });
    expect(nav.statusCode).toBe(200);
    expect(nav.body).toContain('<div id="root">');
  });
});

describe('controlled 4xx and 5xx responses', () => {
  it('maps a framework validation error to the envelope', async () => {
    const s = await build({ clientDir: null });
    s.post(
      '/__test/validate',
      {
        schema: {
          body: {
            type: 'object',
            required: ['name'],
            properties: { name: { type: 'string' } },
          },
        },
      },
      async () => ({ ok: true }),
    );

    const res = await s.inject({
      method: 'POST',
      url: '/__test/validate',
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: 'bad_request',
      retryable: false,
      correlationId: expect.any(String),
    });
  });

  it('maps an unexpected handler error to a generic retryable 500 logged under the same id', async () => {
    const { logger, lines } = collectingLogger();
    const s = await build({ loggerInstance: logger, clientDir: null });
    s.get('/__test/boom', async () => {
      throw new Error('internal details that must not leak');
    });

    const res = await s.inject({ method: 'GET', url: '/__test/boom' });
    expect(res.statusCode).toBe(500);
    const body = res.json() as {
      code: string;
      message: string;
      correlationId: string;
      retryable: boolean;
    };
    expect(body.code).toBe('server_error');
    expect(body.retryable).toBe(true);
    expect(body.message).not.toContain('internal details');

    // The failure is logged with the same correlation id the client sees.
    const errorLine = lines.find((l) => l.level === 50);
    expect(errorLine).toBeDefined();
    expect(errorLine?.correlationId).toBe(body.correlationId);
  });

  it('keeps a deliberate 4xx status with a normalized code', async () => {
    const s = await build({ clientDir: null });
    s.get('/__test/teapot', async () => {
      throw Object.assign(new Error('I am a teapot'), { statusCode: 418 });
    });

    const res = await s.inject({ method: 'GET', url: '/__test/teapot' });
    expect(res.statusCode).toBe(418);
    expect(res.json()).toMatchObject({
      code: 'client_error',
      retryable: false,
      message: 'I am a teapot',
    });
  });
});
