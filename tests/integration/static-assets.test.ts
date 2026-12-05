/**
 * Same-origin static serving tests (F0 UI spike evidence).
 *
 * Proves the production server can deliver the built client from the
 * same origin as the API: shell at /, immutable caching for hashed
 * assets, SPA fallback for navigation routes, and typed 404s for
 * unknown API/asset paths.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  registerStaticAssets,
  resolveClientDir,
  findBuiltClient,
} from '../../src/server/static-assets.js';

let dir: string;
let clientDir: string;
let server: FastifyInstance | undefined;

const ORIGINAL_CLIENT_DIR_ENV = process.env.ACC_CLIENT_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acc-static-'));
  clientDir = join(dir, 'client');
  mkdirSync(join(clientDir, 'assets'), { recursive: true });
  writeFileSync(
    join(clientDir, 'index.html'),
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  writeFileSync(join(clientDir, 'assets', 'app-abc123.js'), 'console.log(1);');
  delete process.env.ACC_CLIENT_DIR;
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
  if (ORIGINAL_CLIENT_DIR_ENV !== undefined) {
    process.env.ACC_CLIENT_DIR = ORIGINAL_CLIENT_DIR_ENV;
  } else {
    delete process.env.ACC_CLIENT_DIR;
  }
});

describe('resolveClientDir', () => {
  it('uses ACC_CLIENT_DIR when it points at a built client', () => {
    process.env.ACC_CLIENT_DIR = clientDir;
    expect(resolveClientDir()).toBe(clientDir);
  });

  it('returns undefined when ACC_CLIENT_DIR has no index.html', () => {
    // Authoritative env: an invalid explicit dir must not silently fall
    // through to other candidates.
    process.env.ACC_CLIENT_DIR = join(dir, 'missing');
    expect(resolveClientDir()).toBeUndefined();
  });

  it('falls back to conventional locations when env is unset', () => {
    // cwd is the repo root; dist/client exists after a local build.
    // Either result is acceptable (built or not), but the call must not throw.
    expect(() => resolveClientDir()).not.toThrow();
  });
});

describe('findBuiltClient', () => {
  it('returns the first candidate containing index.html', () => {
    const other = join(dir, 'other');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'index.html'), '<html></html>');
    expect(findBuiltClient([other, clientDir])).toBe(other);
  });

  it('skips candidates without index.html and finds later ones', () => {
    expect(findBuiltClient([join(dir, 'missing'), clientDir])).toBe(clientDir);
  });

  it('returns undefined when no candidate is built', () => {
    expect(findBuiltClient([join(dir, 'nope-1'), join(dir, 'nope-2')])).toBeUndefined();
  });

  it('returns undefined for an empty candidate list', () => {
    expect(findBuiltClient([])).toBeUndefined();
  });
});

describe('registerStaticAssets', () => {
  async function buildServer(): Promise<FastifyInstance> {
    const app = Fastify();
    // An API route registered first must win over the static wildcard.
    app.get('/api/v1/info', async () => ({ name: 'test', version: '9.9.9' }));
    await registerStaticAssets(app, { clientDir });
    await app.ready();
    return app;
  }

  it('serves the app shell at /', async () => {
    server = await buildServer();
    const response = await server.inject({ method: 'GET', url: '/' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.body).toContain('<div id="root">');
  });

  it('serves built assets with immutable caching', async () => {
    server = await buildServer();
    const response = await server.inject({
      method: 'GET',
      url: '/assets/app-abc123.js',
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('serves navigation routes through the SPA fallback', async () => {
    server = await buildServer();
    const response = await server.inject({
      method: 'GET',
      url: '/some/client/route',
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.body).toContain('<div id="root">');
  });

  it('keeps explicit API routes ahead of the fallback', async () => {
    server = await buildServer();
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/info',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ version: '9.9.9' });
  });

  it('returns a typed 404 for unknown API paths', async () => {
    server = await buildServer();
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/nope',
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      code: 'not_found',
      correlationId: expect.any(String),
      retryable: false,
    });
  });

  it('treats /health as API surface (typed 404, never the shell)', async () => {
    server = await buildServer();
    // This test server does not register /health, so it must fall to the
    // typed 404 rather than the SPA shell.
    const response = await server.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      code: 'not_found',
      correlationId: expect.any(String),
      retryable: false,
    });
  });

  it('returns 404 for missing asset-like paths instead of the shell', async () => {
    server = await buildServer();
    const response = await server.inject({
      method: 'GET',
      url: '/assets/missing.js',
    });
    expect(response.statusCode).toBe(404);
  });

  it('does not serve the shell for non-GET navigation', async () => {
    server = await buildServer();
    const response = await server.inject({
      method: 'POST',
      url: '/some/client/route',
    });
    expect(response.statusCode).toBe(404);
  });
});
