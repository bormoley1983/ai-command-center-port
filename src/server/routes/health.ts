import { FastifyInstance } from 'fastify';
import { VERSION } from '../version.js';
import type { HealthResponse } from '../../shared/types.js';

export async function healthRoutes(server: FastifyInstance): Promise<void> {
  server.get(
    '/health',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              timestamp: { type: 'string' },
              version: { type: 'string' },
            },
          },
        },
      },
    },
    async (_request, _reply): Promise<HealthResponse> => {
      return {
        status: 'ok',
        timestamp: new Date().toISOString(),
        version: VERSION,
      };
    },
  );
}
