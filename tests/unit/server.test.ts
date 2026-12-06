import { describe, it, expect } from 'vitest';
import { createServer } from '../../src/server/index.js';

describe('Server', () => {
  it('creates server instance', async () => {
    const server = await createServer({ db: null });
    expect(server).toBeDefined();
    await server.close();
  });

  it('responds to health check', async () => {
    const server = await createServer({ db: null });
    const response = await server.inject({
      method: 'GET',
      url: '/health',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toHaveProperty('status', 'ok');
    expect(body).toHaveProperty('timestamp');
    expect(body).toHaveProperty('version');

    await server.close();
  });

  it('responds to api info', async () => {
    const server = await createServer({ db: null });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/info',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toHaveProperty('name', 'AI Command Center Port');
    expect(body).toHaveProperty('version');
    expect(body).toHaveProperty('apiVersion', 'v1');

    await server.close();
  });
});
