/**
 * Security validation tests (F0; ADR 0004 validation requirements 1 and 4).
 *
 * Covers Host/Origin validation (DNS-rebinding and cross-origin rejection),
 * the typed error envelope, and baseline security headers. CSRF tokens and
 * session-cookie hardening are F1 scope (ADR 0004 test plan sections 2-3).
 *
 * Regression guard for the F0 review finding that these hooks existed but
 * no test exercised the rejection branches.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { connect } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../../src/server/index.js';

let server: FastifyInstance | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function build(options?: Parameters<typeof createServer>[0]): Promise<FastifyInstance> {
  // F0 tests exercise the pre-auth server surface; auth routes are opt-in
  // (createServer's default opens config.dbPath, which these tests must
  // not touch). F1 wiring is covered by tests/integration/server-auth.test.ts.
  server = await createServer({ db: null, ...options });
  return server;
}

describe('Host validation (DNS-rebinding protection)', () => {
  it('accepts loopback Host headers, including bracketed IPv6', async () => {
    const s = await build();
    for (const host of ['localhost:3000', '127.0.0.1:3000', '[::1]:3000', '[::1]']) {
      const res = await s.inject({ method: 'GET', url: '/health', headers: { host } });
      expect(res.statusCode, `host=${host}`).toBe(200);
    }
  });

  it('rejects an external Host header with a typed 403', async () => {
    const s = await build();
    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'evil.example.com' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'invalid_host', retryable: false });
  });

  it('rejects Host headers with malformed IPv6 brackets', async () => {
    const s = await build();
    const res = await s.inject({ method: 'GET', url: '/health', headers: { host: '[::1' } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'invalid_host' });
  });

  it('rejects non-allowlisted 127.x addresses (strict loopback list)', async () => {
    const s = await build();
    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: '127.0.0.2:3000' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('rejects a request without a Host header (HTTP/1.0)', async () => {
    const s = await build({ clientDir: null });
    await s.listen({ port: 0, host: '127.0.0.1' });
    const address = s.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : -1;

    // HTTP/1.0 permits omitting Host; the guard must still fail closed.
    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect({ port, host: '127.0.0.1' }, () => {
        socket.write('GET /health HTTP/1.0\r\n\r\n');
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString();
      });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    expect(response).toContain('403');
    expect(response).toContain('invalid_host');

    await s.close();
    server = undefined;
  });
});

describe('Origin validation (cross-origin rejection)', () => {
  it('accepts a same-origin Origin header', async () => {
    const s = await build();
    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('accepts a same-origin bracketed IPv6 Origin header', async () => {
    const s = await build();
    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: '[::1]:3000', origin: 'http://[::1]:3000' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('accepts the Vite dev-proxy shape (browser Host forwarded, matching Origin)', async () => {
    // F1 review finding 3: `npm run dev:client` serves the app on
    // :5173 and proxies /api to the backend. With changeOrigin: false
    // the backend sees the browser's own Host (localhost:5173 —
    // loopback, accepted by the Host guard) and the matching Origin,
    // so sign-in through the dev flow passes the guard. The real
    // browser check lives in tests/e2e-dev/login-dev.spec.ts.
    const s = await build();
    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'localhost:5173', origin: 'http://localhost:5173' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects the rewritten-Host shape changeOrigin: true would produce', async () => {
    // Pins WHY the dev proxy must not rewrite Host: the backend would
    // see the target's Host (127.0.0.1:3000) against the browser's
    // Origin (http://localhost:5173) — the pair mismatches and every
    // login POST through the dev server would be refused.
    const s = await build();
    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: '127.0.0.1:3000', origin: 'http://localhost:5173' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'invalid_origin', retryable: false });
  });

  it('rejects a cross-origin Origin header with a typed 403', async () => {
    const s = await build();
    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'localhost:3000', origin: 'http://evil.example.com' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'invalid_origin', retryable: false });
  });

  it('rejects an Origin with a different port on the same host', async () => {
    const s = await build();
    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'localhost:3000', origin: 'http://localhost:4000' },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('Error envelope (shared ErrorResponse shape)', () => {
  it('403 responses carry code, message, correlationId and retryable', async () => {
    const s = await build();
    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'evil.example.com' },
    });
    const body = res.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      code: expect.any(String),
      message: expect.any(String),
      correlationId: expect.any(String),
      retryable: false,
    });
  });

  it('issues a fresh correlationId per rejected response', async () => {
    const s = await build();
    const headers = { host: 'evil.example.com' };
    const first = await s.inject({ method: 'GET', url: '/health', headers });
    const second = await s.inject({ method: 'GET', url: '/health', headers });
    expect((first.json() as { correlationId: string }).correlationId).not.toBe(
      (second.json() as { correlationId: string }).correlationId,
    );
  });
});

describe('Baseline security headers', () => {
  it('sets nosniff, frame and referrer protections on API responses', async () => {
    const s = await build();
    const res = await s.inject({ method: 'GET', url: '/health' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  it('sets the same protections on rejection responses', async () => {
    const s = await build();
    const res = await s.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'evil.example.com' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });
});
