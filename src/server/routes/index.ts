import { FastifyInstance } from 'fastify';
import { healthRoutes } from './health.js';
import { apiRoutes } from './api.js';
import { spikeRoutes } from './spike.js';

export async function registerRoutes(server: FastifyInstance): Promise<void> {
  await server.register(healthRoutes);
  await server.register(apiRoutes);
  await server.register(spikeRoutes);
}
