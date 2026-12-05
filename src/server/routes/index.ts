import { FastifyInstance } from 'fastify';
import { healthRoutes } from './health.js';
import { apiRoutes } from './api.js';

export async function registerRoutes(server: FastifyInstance): Promise<void> {
  await server.register(healthRoutes);
  await server.register(apiRoutes);
}
