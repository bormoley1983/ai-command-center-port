/**
 * Normal server path for GET /api/v1/provider/availability
 * (M1-1a review finding): the route is registered by createServer
 * with probe evidence wired through CreateServerOptions, not only
 * by manually registering the plugin with an injected probe. The
 * test mints a real session and reads the configured LiteLLM flow
 * end to end.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createAccount } from '../../src/server/auth/account-store.js';
import { hashPassword, SCRYPT_P, SCRYPT_R } from '../../src/server/auth/credentials.js';
import { CALIBRATION_LADDER } from '../../src/server/auth/credentials.js';
import { createSession, SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';
import { createServer } from '../../src/server/index.js';
import type { FastifyInstance } from 'fastify';

let db: AppDatabase;
let server: FastifyInstance | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  db?.close();
});

async function buildWithSession(): Promise<{ cookie: string }> {
  db = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  const accountId = createAccount(db, {
    username: 'owner',
    credential: await hashPassword('correct-horse-battery-staple', {
      n: CALIBRATION_LADDER[0]!,
      r: SCRYPT_R,
      p: SCRYPT_P,
    }),
  });
  saveProviderSettings(
    db,
    {
      endpoint: 'http://127.0.0.1:4000',
      defaultModel: 'cloud-model',
      models: [{ alias: 'cloud-model', classification: 'cloud', operatorConfirmedLocal: false }],
      roleOverrides: {},
      reviewerAlternatives: [],
    },
    0,
  );
  server = await createServer({
    db,
    clientDir: null,
    cliProbeEvidence: async () => ({ codex: 'incompatible-version' }),
  });
  const { token } = createSession(db, { accountId, generation: 1 });
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

describe('availability through createServer', () => {
  it('rejects unauthenticated requests', async () => {
    await buildWithSession();
    const res = await server!.inject({ method: 'GET', url: '/api/v1/provider/availability' });
    expect(res.statusCode).toBe(401);
  });

  it('reports injected probe evidence and configured LiteLLM settings', async () => {
    const { cookie } = await buildWithSession();
    const res = await server!.inject({
      method: 'GET',
      url: '/api/v1/provider/availability',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      providers: Record<string, { uiState: string; apiState: string; probed: boolean }>;
      litellm: { available: boolean; transportLocation: string; classification: string };
    };
    expect(body.providers.codex).toMatchObject({
      uiState: 'incompatible',
      apiState: 'incompatible-version',
      probed: true,
    });
    expect(body.providers.claude).toMatchObject({
      uiState: 'unprobed',
      apiState: 'unprobed',
      probed: false,
    });
    expect(body.litellm).toEqual({
      available: true,
      destination: 'http://127.0.0.1:4000',
      transportLocation: 'loopback',
      classification: 'cloud',
    });
  });
});
