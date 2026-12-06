import { FastifyInstance } from 'fastify';
import { VERSION } from '../version.js';
import type { ApiInfo } from '../../shared/types.js';

export async function apiRoutes(server: FastifyInstance): Promise<void> {
  server.register(async (api: FastifyInstance) => {
    api.get(
      '/api/v1/info',
      {
        schema: {
          response: {
            200: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                version: { type: 'string' },
                apiVersion: { type: 'string' },
              },
            },
          },
        },
      },
      async (_request, _reply): Promise<ApiInfo> => {
        return {
          name: 'AI Command Center Port',
          version: VERSION,
          apiVersion: 'v1',
        };
      },
    );
  });
}
