/**
 * Same-origin static asset serving (F0 UI spike evidence).
 *
 * The production server serves the built client (dist/client) from the
 * same origin as the API, so the browser UI needs no CORS and no
 * cross-origin cookies (technical spec: one service, same-origin UI).
 *
 * Behavior:
 * - static discovery is restricted to VERIFIED build output (F0 review
 *   item 10): a directory only counts as a built client when its
 *   index.html references /assets/ AND an assets/ directory exists —
 *   the source `src/client/index.html` (dev entry, no assets/) can
 *   never be mistaken for a Vite build
 * - `ACC_CLIENT_DIR` is authoritative when set: a value that does not
 *   point at verified build output fails loudly instead of silently
 *   degrading to API-only mode
 * - `GET /` and navigation routes serve the app shell (SPA fallback)
 * - ONLY fingerprinted build assets (name-<hash>.<ext>) under /assets/
 *   get immutable caching, and only successful responses (a 404 under
 *   /assets/ must not be cached by browsers); unhashed assets get no
 *   immutable header
 * - bare `/api`, `/api/*` and `/health` are reserved API surface: they
 *   always produce typed 404s here, never the SPA shell
 * - when no built client exists (dev mode, CI test job), nothing is
 *   registered and the Vite dev server + proxy handle the UI instead
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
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
 * A Vite fingerprint: `<name>-<hash>.<ext>` with a hash of at least 6
 * base64-ish characters (e.g. `index-BwLyLeHy.js`). Unhashed files
 * (`plain.js`, `logo.png`) never match and must not receive immutable
 * caching (F0 review item 10).
 */
const FINGERPRINTED_ASSET = /-[A-Za-z0-9_-]{6,}\.[A-Za-z0-9]+$/;

/**
 * True when `dir` looks like VERIFIED Vite build output: an index.html
 * that references /assets/ (the built shell loads its fingerprinted
 * bundle from there) plus an existing assets/ directory. The source
 * `src/client/index.html` references the dev entry (`/main.tsx`) and
 * has no assets/ directory, so a source tree can never pass this check.
 */
export function isVerifiedBuildOutput(dir: string): boolean {
  const indexPath = join(dir, 'index.html');
  let html: string;
  try {
    if (!existsSync(indexPath) || !statSync(indexPath).isFile()) {
      return false;
    }
    html = readFileSync(indexPath, 'utf8');
  } catch {
    return false;
  }
  if (!/["'(][^"')]*assets\//.test(html)) {
    return false;
  }
  const assetsDir = join(dir, 'assets');
  try {
    return existsSync(assetsDir) && statSync(assetsDir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Return the first candidate directory that contains verified build
 * output. Exported for direct testing of the probe loop.
 */
export function findBuiltClient(candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    if (isVerifiedBuildOutput(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Locate the built client directory. `ACC_CLIENT_DIR` is authoritative
 * when set and MUST point at verified build output — a value that does
 * not fails loudly rather than silently degrading the server to
 * API-only mode (a misconfigured override must never go unnoticed).
 * Otherwise probe the conventional locations relative to the working
 * directory and this module (compiled dist/server and tsx src).
 */
export function resolveClientDir(): string | undefined {
  const explicit = process.env.ACC_CLIENT_DIR;
  if (explicit !== undefined && explicit.trim() !== '') {
    if (!isVerifiedBuildOutput(explicit)) {
      throw new Error(
        `ACC_CLIENT_DIR "${explicit}" does not point at verified build output ` +
          '(expected index.html referencing /assets/ plus an assets/ directory).',
      );
    }
    return explicit;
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

  // Immutable caching for FINGERPRINTED build assets only, and only for
  // successful responses: a 404 under /assets/ must not be cached by
  // browsers, and unhashed assets must not inherit immutable caching
  // (F0 review item 10).
  server.addHook('onSend', async (request, reply, payload) => {
    const url = request.url.split('?')[0];
    if (url.startsWith('/assets/') && reply.statusCode >= 200 && reply.statusCode < 400) {
      const lastSegment = url.slice('/assets/'.length).split('/')[0];
      if (FINGERPRINTED_ASSET.test(lastSegment)) {
        reply.header('Cache-Control', IMMUTABLE_ASSET_CACHE);
      }
    }
    return payload;
  });

  // SPA fallback: navigation GETs receive the app shell; the reserved
  // API surface (bare /api, /api/*, /health) and asset-like requests
  // remain typed 404s — bare /api must never fall through to the shell.
  server.setNotFoundHandler((request, reply) => {
    const url = request.url.split('?')[0];
    const isApi = url === '/api' || url.startsWith('/api/') || url === '/health';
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
