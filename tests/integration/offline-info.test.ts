/**
 * R3: /api/v1/info exposes the network mode and explicit
 * cloud-feature availability states.
 */
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { apiRoutes } from '../../src/server/routes/api.js';

let app: FastifyInstance;

afterEach(async () => {
  await app.close();
});

async function build(networkMode: 'online' | 'offline'): Promise<void> {
  app = Fastify();
  app.decorate('networkMode', networkMode);
  await app.register(apiRoutes);
  await app.ready();
}

describe('GET /api/v1/info network mode', () => {
  it('reports online with cloud features available', async () => {
    await build('online');
    const res = await app.inject({ method: 'GET', url: '/api/v1/info' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.networkMode).toBe('online');
    expect(
      body.cloudFeatures.every((entry: { state: string }) => entry.state === 'available'),
    ).toBe(true);
  });

  it('reports offline with explicit unavailable cloud features', async () => {
    await build('offline');
    const res = await app.inject({ method: 'GET', url: '/api/v1/info' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.networkMode).toBe('offline');
    const byFeature = Object.fromEntries(
      body.cloudFeatures.map((entry: { feature: string; state: string; reason: string }) => [
        entry.feature,
        entry,
      ]),
    );
    expect(byFeature['remote-clone'].state).toBe('unavailable');
    expect(byFeature['remote-clone'].reason).toContain('offline');
    expect(byFeature['cloud-reviewer'].state).toBe('unavailable');
    expect(byFeature['transcription'].state).toBe('unavailable');
  });
});
