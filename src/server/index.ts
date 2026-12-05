import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { registerRoutes } from './routes/index.js';
import { registerStaticAssets, resolveClientDir } from './static-assets.js';
import { logger, loggerOptions } from './logger.js';
import { isLoopbackHostname, parseHostHeader, explicitBindAddress } from './loopback.js';
import { sendError } from './errors.js';

function isMainModule(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  try {
    return realpathSync.native(argv1) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/** Baseline security headers on every response, including 403/404s. */
function registerSecurityHeaders(server: FastifyInstance): void {
  server.addHook('onSend', async (_request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; form-action 'self'",
    );
  });
}

export async function createServer(): Promise<FastifyInstance> {
  const server = Fastify({ logger: loggerOptions });

  // Register plugins
  await server.register(cookie, {
    secret: config.sessionSecret,
  });

  registerSecurityHeaders(server);

  // Host/Origin validation: loopback-only binding guard (DNS-rebinding
  // protection) and cross-origin rejection. Host parsing lives in
  // loopback.ts so bracketed IPv6 ("[::1]:3000") is handled correctly.
  server.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host;
    const hostname = host !== undefined ? parseHostHeader(host) : undefined;
    if (hostname === undefined || !isLoopbackHostname(hostname)) {
      sendError(reply, 403, 'invalid_host', 'Only loopback connections are allowed');
      return;
    }

    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}`) {
      sendError(reply, 403, 'invalid_origin', 'Cross-origin requests are not allowed');
      return;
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

// Start server if running directly
if (isMainModule()) {
  const start = async (): Promise<void> => {
    let server: FastifyInstance | undefined;
    try {
      server = await createServer();

      // config.parseConfig has already rejected non-loopback HOST values in
      // every mode; bind an explicit loopback address (never 0.0.0.0) and
      // keep the Host/Origin request checks independent of the binding.
      const bindHost = explicitBindAddress(config.host);
      await server.listen({
        port: config.port,
        host: bindHost,
      });

      logger.info(`Server listening on http://${bindHost}:${config.port}`);
    } catch (err) {
      if (server) {
        server.log.error(err);
      } else {
        logger.error(err);
      }
      process.exit(1);
    }

    // Graceful shutdown: stop accepting connections, let in-flight requests
    // finish, then exit. (F6 extends this with interrupted-work
    // reconciliation; F0 only needs clean process termination.)
    let shuttingDown = false;
    const shutdown = (signal: NodeJS.Signals): void => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      logger.info({ signal }, 'Shutdown signal received; closing server');
      server
        ?.close()
        .then(() => {
          logger.info('Server closed; exiting');
          process.exit(0);
        })
        .catch((err: unknown) => {
          logger.error({ err }, 'Error during shutdown');
          process.exit(1);
        });
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  };

  start();
}
