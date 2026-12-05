import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { config } from './config.js';
import { registerRoutes } from './routes/index.js';
import { logger } from './logger.js';

export async function createServer() {
  const server = Fastify({
    logger: {
      level: config.logLevel,
      transport: {
        target: 'pino-pretty',
        options: {
          translateTime: 'HH:MM:ss Z',
          ignore: 'pid,hostname',
        },
      },
    },
  });

  // Register plugins
  await server.register(cookie, {
    secret: config.sessionSecret,
  });

  // Security headers
  server.addHook('onRequest', async (request, reply) => {
    // Validate Host header - loopback only
    const host = request.headers.host;
    if (!host || !isLoopbackHost(host)) {
      reply.code(403).send({
        error: 'Invalid host',
        message: 'Only loopback connections are allowed',
      });
      return;
    }

    // Validate Origin header for cross-origin protection
    const origin = request.headers.origin;
    if (origin) {
      const expectedOrigin = `http://${host}`;
      if (origin !== expectedOrigin) {
        reply.code(403).send({
          error: 'Invalid origin',
          message: 'Cross-origin requests are not allowed',
        });
        return;
      }
    }
  });

  // Register routes
  await registerRoutes(server);

  return server;
}

function isLoopbackHost(host: string): boolean {
  const hostname = host.split(':')[0];
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

// Start server if running directly
if (import.meta.url === `file://${process.argv[1]}`) {
  const start = async () => {
    try {
      const server = await createServer();
      
      await server.listen({
        port: config.port,
        host: config.host,
      });

      logger.info(`Server listening on http://${config.host}:${config.port}`);
    } catch (err) {
      server.log.error(err);
      process.exit(1);
    }
  };

  start();
}