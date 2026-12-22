/**
 * GET /api/v1/provider/availability (M1-1a roles-and-contract-suite):
 * the production consumer of providerAvailabilityReport. The session
 * guard is mocked pass-through (guard behaviour is covered by the
 * auth route suites); this suite exercises the report wiring against
 * stored settings and injected CLI probe states.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { saveProviderSettings, type ProviderSettings } from '../../src/server/provider/settings.js';
import { providerRoutes } from '../../src/server/routes/provider.js';
import type { CliProbeState, CliProviderId } from '../../src/server/provider/cli/capability.js';

vi.mock('../../src/server/routes/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/routes/auth.js')>();
  return { ...actual, requireSession: vi.fn((): (() => Promise<void>) => async () => undefined) };
});

let db: AppDatabase;
let app: FastifyInstance;

function settings(overrides: Partial<ProviderSettings> = {}): ProviderSettings {
  return {
    endpoint: 'https://litellm.example.com',
    defaultModel: 'cloud-model',
    models: [{ alias: 'cloud-model', classification: 'cloud', operatorConfirmedLocal: false }],
    roleOverrides: {},
    reviewerAlternatives: [],
    revision: 1,
    updatedAt: '2026-12-06T00:00:00.000Z',
    ...overrides,
  };
}

async function build(
  cliProbes?: () => Promise<Partial<Record<CliProviderId, CliProbeState>>>,
): Promise<void> {
  app = Fastify();
  await app.register(providerRoutes, { db, ...(cliProbes ? { cliProbes } : {}) });
  await app.ready();
}

beforeEach(() => {
  db = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
});

afterEach(async () => {
  await app.close();
  db.close();
});

describe('GET /api/v1/provider/availability', () => {
  it('reports unprobed CLI providers and LiteLLM from stored settings', async () => {
    saveProviderSettings(db, settings(), 0);
    await build();
    const res = await app.inject({ method: 'GET', url: '/api/v1/provider/availability' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as ReturnType<
      typeof import('../../src/server/provider/cli/selection.js').providerAvailabilityReport
    >;
    expect(body.providers.codex.uiState).toBe('unprobed');
    expect(body.providers.claude.uiState).toBe('unprobed');
    expect(body.providers.codex.apiState).toBe('unprobed');
    expect(body.providers.claude.apiState).toBe('unprobed');
    expect(body.litellm).toEqual({
      available: true,
      destination: 'https://litellm.example.com',
      transportLocation: 'remote',
      classification: 'cloud',
    });
  });

  it('surfaces injected probe states distinctly while LiteLLM stays usable', async () => {
    saveProviderSettings(db, settings(), 0);
    await build(async () => ({ codex: 'missing-installation', claude: 'incompatible-version' }));
    const res = await app.inject({ method: 'GET', url: '/api/v1/provider/availability' });
    const body = res.json() as {
      providers: Record<string, { uiState: string }>;
      litellm: { available: boolean };
    };
    expect(body.providers.codex.uiState).toBe('missing');
    expect(body.providers.claude.uiState).toBe('incompatible');
    expect(body.litellm.available).toBe(true);
  });

  it('reports LiteLLM unavailable when no settings are stored', async () => {
    await build(async () => ({ codex: 'ready-read-only' }));
    const res = await app.inject({ method: 'GET', url: '/api/v1/provider/availability' });
    const body = res.json() as {
      providers: Record<string, { uiState: string }>;
      litellm: { available: boolean; destination: string; classification: string };
    };
    expect(body.providers.codex.uiState).toBe('available');
    expect(body.providers.claude.uiState).toBe('unprobed');
    expect(body.litellm.available).toBe(false);
    expect(body.litellm.classification).toBe('unknown');
  });

  it('takes the model route claim from settings, not from the loopback endpoint', async () => {
    saveProviderSettings(
      db,
      settings({
        endpoint: 'http://127.0.0.1:4000',
        models: [{ alias: 'cloud-model', classification: 'cloud', operatorConfirmedLocal: false }],
      }),
      0,
    );
    await build();
    const res = await app.inject({ method: 'GET', url: '/api/v1/provider/availability' });
    const body = res.json() as { litellm: { transportLocation: string; classification: string } };
    expect(body.litellm.transportLocation).toBe('loopback');
    expect(body.litellm.classification).toBe('cloud');
  });
});
