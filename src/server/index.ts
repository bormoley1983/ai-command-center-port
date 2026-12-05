import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import cookie from '@fastify/cookie';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { registerRoutes } from './routes/index.js';
import { registerStaticAssets, resolveClientDir } from './static-assets.js';
import { logger, loggerOptions } from './logger.js';
import { isLoopbackHostname, parseHostHeader, explicitBindAddress } from './loopback.js';
import { sendError, mapErrorToEnvelope } from './errors.js';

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

export interface CreateServerOptions {
  /**
   * Logger CONFIG for the Fastify instance. Defaults to the shared
   * redacted loggerOptions.
   */
  logger?: FastifyServerOptions['logger'];
  /**
   * Logger INSTANCE (a pino logger). Fastify v5 keeps config and
   * instance options separate; tests pass a pino instance writing to a
   * collecting stream to assert on log lines (e.g. "no duplicate-reply
   * warnings"). Takes precedence over `logger` when set.
   */
  loggerInstance?: FastifyBaseLogger;
  /**
   * Built client directory to serve same-origin. `undefined` probes the
   * conventional locations (resolveClientDir); `null` disables static
   * serving entirely (tests and API-only deployments).
   */
  clientDir?: string | null;
}

export async function createServer(options: CreateServerOptions = {}): Promise<FastifyInstance> {
  const server = Fastify(
    options.loggerInstance !== undefined
      ? { loggerInstance: options.loggerInstance }
      : { logger: options.logger ?? loggerOptions },
  );

  // Register plugins
  await server.register(cookie, {
    secret: config.sessionSecret,
  });

  registerSecurityHeaders(server);

  // Host/Origin validation: loopback-only binding guard (DNS-rebinding
  // protection) and cross-origin rejection. Host parsing lives in
  // loopback.ts so bracketed IPv6 ("[::1]:3000") is handled correctly.
  //
  // The rejection paths RETURN the sent reply: in Fastify v5 an async
  // hook must return the reply object to stop the request lifecycle.
  // Sending without returning let the lifecycle continue into the route
  // handler, which attempted a second send (FST_ERR_REP_ALREADY_SENT —
  // the CI failure fixed by F0 review item 6).
  server.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host;
    const hostname = host !== undefined ? parseHostHeader(host) : undefined;
    if (hostname === undefined || !isLoopbackHostname(hostname)) {
      return sendError(reply, 403, 'invalid_host', 'Only loopback connections are allowed');
    }

    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}`) {
      return sendError(reply, 403, 'invalid_origin', 'Cross-origin requests are not allowed');
    }
    return undefined;
  });

  // Register routes
  await registerRoutes(server);

  // Same-origin client serving when a built client exists (F0 UI spike).
  // Dev mode uses the Vite server + proxy instead; CI test jobs run
  // without a build.
  const clientDir = options.clientDir !== undefined ? options.clientDir : resolveClientDir();

  // Typed 404 + common error handler, independent of static serving
  // (F0 review item 6). Fastify v5 forbids setting the not-found handler
  // twice, so exactly one is registered:
  // - with a built client, registerStaticAssets installs the SPA-aware
  //   handler (shell for navigation GETs; typed 404 envelope for API and
  //   asset-like paths);
  // - without one, the typed 404 below covers every unmatched route, so
  //   the error contract holds with or without a client build.
  if (clientDir) {
    await registerStaticAssets(server, { clientDir });
    server.log.info({ clientDir }, 'Serving built client on the same origin');
  } else {
    server.setNotFoundHandler((request, reply) => {
      const url = request.url.split('?')[0];
      sendError(reply, 404, 'not_found', `No route for ${request.method} ${url}`);
    });
  }

  // One request identifier everywhere: the envelope's correlationId is
  // request.id (logged by Fastify under the reqId label), and the log
  // lines below carry it explicitly as well.
  server.setErrorHandler((error, request, reply) => {
    const mapping = mapErrorToEnvelope(error);
    if (mapping.statusCode >= 500) {
      request.log.error({ err: error, correlationId: request.id }, 'unhandled request error');
    } else {
      request.log.warn({ correlationId: request.id, code: mapping.code }, 'client error');
    }
    return sendError(reply, mapping.statusCode, mapping.code, mapping.message, mapping.retryable);
  });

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
