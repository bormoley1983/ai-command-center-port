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
import type { FastifyInstance } from 'fastify';
import { createServer } from '../../src/server/index.js';

let server: FastifyInstance | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function build(): Promise<FastifyInstance> {
  server = await createServer();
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
