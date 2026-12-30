import { FastifyInstance } from 'fastify';
import { VERSION } from '../version.js';
import { cloudFeatureAvailability, getServerNetworkMode } from '../offline.js';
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
                networkMode: { type: 'string', enum: ['online', 'offline'] },
                cloudFeatures: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      feature: { type: 'string' },
                      state: { type: 'string', enum: ['available', 'unavailable'] },
                      reason: { type: 'string' },
                    },
                    required: ['feature', 'state', 'reason'],
                  },
                },
              },
              required: ['name', 'version', 'apiVersion', 'networkMode', 'cloudFeatures'],
            },
          },
        },
      },
      async (): Promise<ApiInfo> => {
        const networkMode = getServerNetworkMode(
          server as unknown as { networkMode?: 'online' | 'offline' },
        );
        return {
          name: 'AI Command Center Port',
          version: VERSION,
          apiVersion: 'v1',
          networkMode,
          cloudFeatures: cloudFeatureAvailability(networkMode),
        };
      },
    );
  });
}
