import { FastifyInstance } from 'fastify';

export async function apiRoutes(server: FastifyInstance) {
  server.register(async (api) => {
    api.get('/api/v1/info', {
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
    }, async (request, reply) => {
      return {
        name: 'AI Command Center Port',
        version: '0.1.0',
        apiVersion: 'v1',
      };
    });
  });
}