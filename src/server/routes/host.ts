import { platform, arch } from 'node:os';
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { VERSION } from '../version.js';
import { getReleaseHistory } from '../host/releases.js';
import { buildHostStatus } from '../host/status.js';

export interface HostRoutesOptions {
  db: AppDatabase;
  sessionDeps?: SessionDeps;
  /** Test override for the reported version (production: VERSION). */
  version?: string;
  /** Test override for the current-entry date (production: today). */
  today?: () => string;
}

/**
 * S17 host controls (Task 11). Read-only by design: the R1 LAN dependency
 * is resolved by gating, not by assuming LAN access. The server binds to
 * loopback only and LAN/host control requires explicit R1 enablement
 * (authenticated HTTPS, origin/host protections, documented trust setup),
 * which is not enabled. Host actions therefore report platform-specific
 * reasons instead of mutating the host, and no mutation route exists.
 * Fallback: manage the service locally on this machine (CLI / OS service).
 */
export async function hostRoutes(
  server: FastifyInstance,
  options: HostRoutesOptions,
): Promise<void> {
  const guard = requireSession(options.db, options.sessionDeps ?? {});
  const version = options.version ?? VERSION;
  server.get('/api/v1/host/status', { preHandler: guard }, async () => ({
    host: buildHostStatus(platform(), arch(), version),
  }));
  server.get('/api/v1/host/releases', { preHandler: guard }, async () => ({
    releases: getReleaseHistory(
      version,
      options.today ?? ((): string => new Date().toISOString().slice(0, 10)),
    ),
  }));
}
