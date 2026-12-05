/**
 * Same-origin static asset serving (F0 UI spike evidence).
 *
 * The production server serves the built client (dist/client) from the
 * same origin as the API, so the browser UI needs no CORS and no
 * cross-origin cookies (technical spec: one service, same-origin UI).
 *
 * Behavior:
 * - `GET /` and navigation routes serve the app shell (SPA fallback)
 * - hashed build assets under /assets/ get immutable caching
 * - unknown /api/* and asset-like paths stay 404 with a typed envelope
 * - when no built client exists (dev mode, CI test job), nothing is
 *   registered and the Vite dev server + proxy handle the UI instead
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { sendError } from './errors.js';

export interface StaticAssetsOptions {
  /** Directory containing the built client (index.html + assets/). */
  clientDir: string;
}

const IMMUTABLE_ASSET_CACHE = 'public, max-age=31536000, immutable';

/**
 * Return the first candidate directory that contains a built client
 * (index.html present). Exported for direct testing of the probe loop.
 */
export function findBuiltClient(candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Locate the built client directory. `ACC_CLIENT_DIR` is authoritative
 * when set. Otherwise probe the conventional locations relative to the
 * working directory and this module (compiled dist/server and tsx src).
 */
export function resolveClientDir(): string | undefined {
  const explicit = process.env.ACC_CLIENT_DIR;
  if (explicit) {
    return findBuiltClient([explicit]);
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return findBuiltClient([
    resolve(process.cwd(), 'dist', 'client'),
    resolve(moduleDir, '..', 'client'),
    resolve(moduleDir, '..', '..', 'dist', 'client'),
  ]);
}

/** Register static serving + SPA fallback for a built client directory. */
export async function registerStaticAssets(
  server: FastifyInstance,
  options: StaticAssetsOptions,
): Promise<void> {
  const { clientDir } = options;

  await server.register(fastifyStatic, {
    root: clientDir,
    // Wildcard stays enabled; explicit API/health routes always win, and
    // unmatched paths fall through to the SPA handler below.
  });

  // Immutable caching for hashed build assets only, and only for successful
  // responses (a 404 under /assets/ must not be cached by browsers).
  server.addHook('onSend', async (request, reply, payload) => {
    const url = request.url.split('?')[0];
    if (url.startsWith('/assets/') && reply.statusCode >= 200 && reply.statusCode < 400) {
      reply.header('Cache-Control', IMMUTABLE_ASSET_CACHE);
    }
    return payload;
  });

  // SPA fallback: navigation GETs receive the app shell; unknown API
  // paths and asset-like requests remain typed 404s.
  server.setNotFoundHandler((request, reply) => {
    const url = request.url.split('?')[0];
    const isApi = url.startsWith('/api/') || url === '/health';
    const segments = url.split('/');
    const lastSegment = segments[segments.length - 1];
    const looksLikeAsset = lastSegment.includes('.');
    if (request.method === 'GET' && !isApi && !looksLikeAsset) {
      reply.type('text/html');
      return reply.sendFile('index.html');
    }
    sendError(reply, 404, 'not_found', `No route for ${request.method} ${url}`);
  });
}
