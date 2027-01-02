import { platform, arch } from 'node:os';
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { VERSION } from '../version.js';
import { RELEASE_NOTES } from '../host/releases.js';

export interface HostRoutesOptions {
  db: AppDatabase;
  sessionDeps?: SessionDeps;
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
  server.get('/api/v1/host/status', { preHandler: guard }, async () => ({
    host: {
      platform: platform(),
      architecture: arch(),
      version: VERSION,
      loopbackOnly: true,
      lanEnabled: false,
      hostActionsAvailable: false,
      browserSessionSeparate: true,
      limitations: [
        'LAN access is not enabled (R1); the server binds to loopback only.',
        'Host process control is not exposed over HTTP; use the local service controls on this machine.',
      ],
      unavailableActions: [
        {
          id: 'restart-service',
          label: 'Restart service',
          reason:
            'Host process control is not exposed over HTTP; use the local service controls on this machine. LAN/host control requires explicit R1 enablement, which is not enabled.',
        },
        {
          id: 'stop-service',
          label: 'Stop service',
          reason:
            'Stopping the service would end this browser session. Host process control is not exposed over HTTP; use the local service controls on this machine.',
        },
        {
          id: 'change-network',
          label: 'Change network exposure',
          reason:
            'Network exposure changes require explicit R1 enablement (authenticated HTTPS and documented trust setup) and are not available from the browser.',
        },
      ],
    },
  }));
  server.get('/api/v1/host/releases', { preHandler: guard }, async () => ({
    releases: RELEASE_NOTES,
  }));
}
