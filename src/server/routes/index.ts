import { FastifyInstance } from 'fastify';
import { healthRoutes } from './health.js';
import { apiRoutes } from './api.js';

export async function registerRoutes(server: FastifyInstance) {
  await server.register(healthRoutes);
  await server.register(apiRoutes);
}