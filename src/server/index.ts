import Fastify, { FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { registerRoutes } from './routes/index.js';
import { registerStaticAssets, resolveClientDir } from './static-assets.js';
import { logger } from './logger.js';

function isMainModule(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  try {
    return (
      realpathSync.native(argv1) === realpathSync.native(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

export async function createServer(): Promise<FastifyInstance> {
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

  // Same-origin client serving when a built client exists (F0 UI spike).
  // Dev mode uses the Vite server + proxy instead; CI test jobs run
  // without a build.
  const clientDir = resolveClientDir();
  if (clientDir) {
    await registerStaticAssets(server, { clientDir });
    server.log.info({ clientDir }, 'Serving built client on the same origin');
  }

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
if (isMainModule()) {
  const start = async (): Promise<void> => {
    let server: FastifyInstance | undefined;
    try {
      server = await createServer();
      
      await server.listen({
        port: config.port,
        host: config.host,
      });

      logger.info(`Server listening on http://${config.host}:${config.port}`);
    } catch (err) {
      if (server) {
        server.log.error(err);
      } else {
        logger.error(err);
      }
      process.exit(1);
    }
  };

  start();
}