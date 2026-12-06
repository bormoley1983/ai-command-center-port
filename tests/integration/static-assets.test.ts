/**
 * Same-origin static serving tests (F0 UI spike evidence).
 *
 * Proves the production server can deliver the built client from the
 * same origin as the API: shell at /, immutable caching for HASHED
 * assets only, SPA fallback for navigation routes, typed 404s for the
 * reserved API surface (including bare /api) and unknown asset paths,
 * and verified-build-output discovery (F0 review item 10).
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
  isVerifiedBuildOutput,
} from '../../src/server/static-assets.js';

let dir: string;
let clientDir: string;
let server: FastifyInstance | undefined;

const ORIGINAL_CLIENT_DIR_ENV = process.env.ACC_CLIENT_DIR;

/** A minimal VERIFIED build output: index.html referencing /assets/ + assets/. */
function writeBuiltClient(target: string): void {
  mkdirSync(join(target, 'assets'), { recursive: true });
  writeFileSync(
    join(target, 'index.html'),
    '<!doctype html><html><head><script type="module" crossorigin src="/assets/app-abc123.js"></script></head>' +
      '<body><div id="root"></div></body></html>',
  );
  writeFileSync(join(target, 'assets', 'app-abc123.js'), 'console.log(1);');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acc-static-'));
  clientDir = join(dir, 'client');
  writeBuiltClient(clientDir);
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

describe('isVerifiedBuildOutput (F0 review item 10)', () => {
  it('accepts a directory whose index.html references /assets/ with an assets dir', () => {
    expect(isVerifiedBuildOutput(clientDir)).toBe(true);
  });

  it('rejects a SOURCE tree (index.html referencing the dev entry, no assets dir)', () => {
    // This is exactly the src/client/index.html shape: the dev entry
    // reference and no assets/ directory — it must never pass as a build.
    const sourceDir = join(dir, 'source-client');
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(
      join(sourceDir, 'index.html'),
      '<!doctype html><html><body><div id="root"></div></body></html>' +
        '<script type="module" src="/main.tsx"></script>',
    );
    expect(isVerifiedBuildOutput(sourceDir)).toBe(false);
  });

  it('rejects an index.html that references /assets/ but has no assets dir', () => {
    const htmlOnly = join(dir, 'html-only');
    mkdirSync(htmlOnly, { recursive: true });
    writeFileSync(
      join(htmlOnly, 'index.html'),
      '<html><head><script src="/assets/app-abc123.js"></script></head></html>',
    );
    expect(isVerifiedBuildOutput(htmlOnly)).toBe(false);
  });

  it('rejects an assets dir without index.html, and empty/missing dirs', () => {
    const assetsOnly = join(dir, 'assets-only');
    mkdirSync(join(assetsOnly, 'assets'), { recursive: true });
    expect(isVerifiedBuildOutput(assetsOnly)).toBe(false);
    expect(isVerifiedBuildOutput(join(dir, 'missing'))).toBe(false);
  });
});

describe('resolveClientDir', () => {
  it('uses ACC_CLIENT_DIR when it points at verified build output', () => {
    process.env.ACC_CLIENT_DIR = clientDir;
    expect(resolveClientDir()).toBe(clientDir);
  });

  it('fails loudly when ACC_CLIENT_DIR does not point at verified build output', () => {
    // Authoritative env: a misconfigured override must never silently
    // degrade the server to API-only mode (F0 review item 10).
    process.env.ACC_CLIENT_DIR = join(dir, 'missing');
    expect(() => resolveClientDir()).toThrow(/ACC_CLIENT_DIR/);
  });

  it('fails loudly when ACC_CLIENT_DIR points at a source tree', () => {
    // The source index.html (dev entry reference, no assets/) is NOT
    // verified build output, even though index.html exists.
    const sourceDir = join(dir, 'source-client');
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, 'index.html'), '<html><script src="/main.tsx"></script></html>');
    process.env.ACC_CLIENT_DIR = sourceDir;
    expect(() => resolveClientDir()).toThrow(/verified build output/);
  });

  it('falls back to conventional locations when env is unset', () => {
    // cwd is the repo root; dist/client exists after a local build.
    // Either result is acceptable (built or not), but the call must not throw.
    expect(() => resolveClientDir()).not.toThrow();
  });
});

describe('findBuiltClient', () => {
  it('returns the first candidate with verified build output', () => {
    const other = join(dir, 'other');
    writeBuiltClient(other);
    expect(findBuiltClient([other, clientDir])).toBe(other);
  });

  it('skips source trees and finds later verified candidates', () => {
    // A source tree (index.html, no assets/) is skipped even when it
    // comes first — it can never be mistaken for a build.
    const sourceDir = join(dir, 'source-client');
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, 'index.html'), '<html><script src="/main.tsx"></script></html>');
    expect(findBuiltClient([sourceDir, clientDir])).toBe(clientDir);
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

  it('serves fingerprinted assets with immutable caching', async () => {
    server = await buildServer();
    const response = await server.inject({
      method: 'GET',
      url: '/assets/app-abc123.js',
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('does NOT give immutable caching to unhashed assets (F0 review item 10)', async () => {
    server = await buildServer();
    writeFileSync(join(clientDir, 'assets', 'plain.js'), 'console.log(2);');
    writeFileSync(join(clientDir, 'assets', 'logo.png'), 'not-really-a-png');
    // Unhashed assets may carry a conservative revalidation header
    // (@fastify/static defaults to max-age=0) but never `immutable`.
    const plain = await server.inject({ method: 'GET', url: '/assets/plain.js' });
    expect(plain.statusCode).toBe(200);
    expect(plain.headers['cache-control'] ?? '').not.toContain('immutable');
    const logo = await server.inject({ method: 'GET', url: '/assets/logo.png' });
    expect(logo.statusCode).toBe(200);
    expect(logo.headers['cache-control'] ?? '').not.toContain('immutable');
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

  it('reserves BARE /api for API routing — never the SPA shell (F0 review item 10)', async () => {
    server = await buildServer();
    const response = await server.inject({ method: 'GET', url: '/api' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      code: 'not_found',
      correlationId: expect.any(String),
      retryable: false,
    });
    // Also reserved for non-GET methods.
    const post = await server.inject({ method: 'POST', url: '/api' });
    expect(post.statusCode).toBe(404);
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
    // A 404 under /assets/ must never carry the immutable cache header.
    expect(response.headers['cache-control']).toBeUndefined();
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
