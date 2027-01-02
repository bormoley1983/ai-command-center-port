import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import cookie from '@fastify/cookie';
import { realpathSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';
import { config } from './config.js';
import { registerRoutes } from './routes/index.js';
import { openDatabase, type AppDatabase } from './db/database.js';
import { runMigrations } from './db/migrations.js';
import { allMigrations } from './db/migrations-baseline.js';
import { authRoutes, requireSession } from './routes/auth.js';
import { SESSION_COOKIE_NAME, verifySession } from './auth/sessions.js';
import {
  recoverAtStartup,
  acquireOwnershipLease,
  releaseOwnershipLease,
  renewOwnershipLease,
  type IntegrationFs,
} from './integration/store.js';
import { reconcileF6AppliedAggregates } from './integration/f6-bridge.js';
import { boardRoutes } from './routes/board.js';
import { providerRoutes } from './routes/provider.js';
import { launchRoutes } from './routes/launch.js';
import { collectDefaultCliProbeEvidence } from './provider/cli/probe-evidence.js';
import { runRoutes } from './routes/runs.js';
import { metricsRoutes } from './routes/metrics.js';
import { recoveryRoutes } from './routes/recovery.js';
import { operationsRoutes } from './routes/operations.js';
import { s3s4Routes } from './routes/s3-s4.js';
import { integrationRoutes } from './routes/integration.js';
import { conversationRoutes } from './routes/conversation.js';
import { attachmentRoutes } from './routes/attachments.js';
import { preferenceRoutes } from './routes/preferences.js';
import { hostRoutes } from './routes/host.js';
import { catalogueRoutes } from './routes/agent-catalogue.js';
import { agentsTeamsRoutes } from './routes/agents-teams.js';
import { lifecycleRoutes } from './routes/lifecycle.js';
import { isDraining, setBootId } from './lifecycle/store.js';
import { cleanupStagedAttachments } from './attachments/store.js';
import { LoginRateLimiter } from './auth/rate-limit.js';
import type { SessionDeps } from './auth/sessions.js';
import { reconcileStaleReservations } from './workspace/reservations.js';
import { reconcileStartupOperations } from './workspace/reconciliation.js';
import { reconcileRetentionCleanup, RETENTION_CLEANUP_INTERVAL_MS } from './retention/cleanup.js';
import { reconcileWorkerHandoffsOnStartup } from './worker/correction-handoff.js';
import { syncAllProjections, buildStartupSyncLog } from './progress-log/lifecycle.js';
import { createRetryScheduler } from './review/retry-dispatch.js';
import { registerStaticAssets, resolveClientDir } from './static-assets.js';
import { logger, loggerOptions } from './logger.js';
import { isLoopbackHostname, parseHostHeader, explicitBindAddress } from './loopback.js';
import { sendError, mapErrorToEnvelope } from './errors.js';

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
  /**
   * M2 S3/S4: directory for git-permissions and routing state. When set
   * (and auth is enabled), the session-guarded S3/S4 routes are
   * registered; assistance stays disabled unless the embedding caller
   * configures it through the routes factory.
   */
  s3s4StateDir?: string;
  /**
   * M2 S4 opt-in assistance wiring for the S3/S4 routes. When omitted,
   * assistance is disabled and dispatch returns 503.
   */
  s3s4Assistance?: {
    config: import('./routing/assistance.js').AssistanceConfig;
    provider: (manifest: import('./routing/assistance.js').OutboundManifest) => Promise<string>;
    deliverToLocalWorker: (
      manifest: import('./routing/assistance.js').OutboundManifest,
      result: string,
    ) => Promise<string>;
    verifyReceipt: import('./routing/assistance.js').LocalReceiptVerifier;
  };
  /**
   * Database for the auth routes (F1). Resolution:
   * - an instance: that connection is used and NOT closed with the
   *   server (the caller stays the owner);
   * - `null`: auth routes are not registered (F0 tests and API-only
   *   deployments without an account store);
   * - unset: the database at `dbPath` (default `config.dbPath`) is
   *   opened, migrated and OWNED — closed when the server closes.
   * Migrations are idempotent: restarting never rewrites applied
   * versions, and a fresh install starts with the schema and no account
   * (the host setup command creates it — M0-01).
   */
  db?: AppDatabase | null;
  /** Path opened + owned when `db` is unset (default: config.dbPath). */
  dbPath?: string;
  /** Run per-project startup recovery against a caller-supplied `db`
   *  (default: false — the owner process is responsible). Opt in only
   *  when this process is the sole service instance for that database. */
  recoverSharedDb?: boolean;
  /** Login rate limiter (tests inject a fake clock). */
  rateLimiter?: LoginRateLimiter;
  /** Secure attribute for session/CSRF cookies — HTTPS only (F1: false). */
  cookieSecure?: boolean;
  /** Injectable session clock (tests). */
  sessionDeps?: SessionDeps;
  /**
   * External-CLI probe-evidence source for the provider
   * availability route (M1-1a). Defaults to the shared registry in
   * provider/cli/probe-evidence.ts (unprobed until an adapter
   * registers and probes itself). Tests inject fixture evidence.
   */
  cliProbeEvidence?: () => Promise<import('./provider/cli/probe-evidence.js').CliProbeEvidence>;
  /**
   * Round-1 K3 (request 83fdd5e4): override the retry scheduler's
   * owner-process liveness predicate. Production uses real PID liveness
   * (the F4.1 reservation helper) — a stranded retry row is reconciled ONLY
   * when its recorded owner is provably dead, so a second service instance
   * never expires a live retry. Tests inject a predicate to simulate a dead
   * (crashed) owner without a real process.
   */
  isProcessAlive?: (pid: number) => boolean;
  /** R3 network mode (default: config.networkMode). 'offline' gates all
   *  outbound model/CLI routing and exposes explicit unavailable states. */
  networkMode?: import('./offline.js').NetworkMode;
}

function recoverProjectsAtStartup(db: AppDatabase, leaseOwnerId?: string): void {
  const projectRoots = db
    .statement<{ root_path: string }>('SELECT root_path FROM projects ORDER BY id')
    .all();
  for (const { root_path } of projectRoots) {
    const startupFs: IntegrationFs = {
      read: (p) => {
        const full = resolve(root_path, p);
        if (!full.startsWith(resolve(root_path) + sep)) {
          throw new Error(`path ${p} escapes project root`);
        }
        return readFileSync(full, 'utf8'); // throws (never null) on failure
      },
      write: (p, c) => {
        writeFileSync(resolve(root_path, p), c, 'utf8');
      },
      remove: (p) => {
        rmSync(resolve(root_path, p), { force: true });
      },
      canonicalRoot: () => realpathSync(root_path),
    };
    recoverAtStartup(db, startupFs, { abandonAll: true, leaseOwnerId });
  }
  // Proactively reconcile completed F6 bridge operations whose
  // aggregate transition was lost to a crash before this process.
  // Runs once, independent of the project-roots loop, so it also
  // fires when no project roots are registered.
  reconcileF6AppliedAggregates(db);
}

export async function createServer(options: CreateServerOptions = {}): Promise<FastifyInstance> {
  const server = Fastify(
    options.loggerInstance !== undefined
      ? { loggerInstance: options.loggerInstance }
      : { logger: options.logger ?? loggerOptions },
  );

  // R3: expose the resolved network mode to route handlers via the
  // instance decoration (read by /api/v1/info and provider routes).
  server.decorate('networkMode', options.networkMode ?? config.networkMode);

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

  // One request identifier everywhere: the envelope's correlationId is
  // request.id (logged by Fastify under the reqId label), and the log
  // lines below carry it explicitly as well.
  //
  // ORDERING (Fastify semantics, verified against 5.12.8): route
  // contexts capture the error handler when the route is compiled, and
  // `await server.register(plugin)` compiles plugin routes IMMEDIATELY.
  // A handler set after route registration therefore never applies to
  // plugin routes (they keep Fastify's default error serialization).
  // The handler must be installed BEFORE registerRoutes runs.
  server.setErrorHandler((error, request, reply) => {
    const mapping = mapErrorToEnvelope(error);
    if (mapping.statusCode >= 500) {
      request.log.error({ err: error, correlationId: request.id }, 'unhandled request error');
    } else {
      request.log.warn({ correlationId: request.id, code: mapping.code }, 'client error');
    }
    return sendError(reply, mapping.statusCode, mapping.code, mapping.message, mapping.retryable);
  });

  // Register routes
  await registerRoutes(server);

  // --- F1: service database + auth routes -------------------------------
  // Resolved per the `db` option contract above. The owned connection is
  // closed through the onClose hook; a shared instance is left to its
  // owner. Auth routes register BEFORE static serving so /api/v1/session
  // matches as a route, not through the typed-404 handler.
  let ownedDb: AppDatabase | null = null;
  let stagedCleanupTimer: ReturnType<typeof setInterval> | null = null;
  let authDb: AppDatabase | null;
  if (options.db === undefined) {
    ownedDb = openDatabase({ path: options.dbPath ?? config.dbPath });
    runMigrations(ownedDb, allMigrations);
    // Reclaim abandoned staged attachment uploads (BLOB bytes included)
    // at startup and hourly; attached rows are never touched. The timer
    // is cleared in onClose (below, before the db closes) and its
    // callback swallows errors so a transient failure cannot kill the
    // process.
    cleanupStagedAttachments(ownedDb);
    stagedCleanupTimer = setInterval(
      () => {
        try {
          if (ownedDb !== null) {
            cleanupStagedAttachments(ownedDb);
          }
        } catch (e) {
          console.error(`staged attachment cleanup failed: ${(e as Error).message}`);
        }
      },
      60 * 60 * 1000,
    );
    stagedCleanupTimer.unref();
    // Ownership lease: recovery with abandonAll is refused while a
    // fresh lease is held by another process.
    const leaseOwnerId = `server:${process.pid}`;
    acquireOwnershipLease(ownedDb, leaseOwnerId, options.dbPath ?? config.dbPath, process.pid);
    // Startup recovery: a fresh process is proof of abandonment for
    // every in-progress apply operation left by a previous process.
    // (A shared/external database is not recovered here: the owner
    // process is responsible for its own startup recovery.)
    // Recovery is per registered project root; a null/legacy root
    // fails closed as uncertain instead of guessing the cwd.
    recoverProjectsAtStartup(ownedDb, leaseOwnerId);
    // Keep the ownership lease fresh so a long-running server is not
    // treated as abandoned by a second process after the 60s staleness
    // window. Fenced: only the recorded owner can renew.
    const owned = ownedDb;
    let leaseClosing = false;
    const leaseTimer = setInterval(() => {
      try {
        if (!renewOwnershipLease(owned, leaseOwnerId)) {
          // The lease was released or taken over: this process no
          // longer owns the database. Fence by closing the server so
          // a second owner is never shadowed by a zombie writer.
          console.error(
            `ownership lease lost for ${leaseOwnerId}; closing server to prevent a zombie writer`,
          );
          void server.close();
        }
      } catch (e) {
        // Suppress only during an orderly shutdown (the onClose hook
        // below sets leaseClosing first); a live renewal error is a
        // real fencing failure and must also close the server.
        if (!leaseClosing) {
          console.error(
            `ownership lease renewal failed for ${leaseOwnerId}: ${(e as Error).message}; closing server`,
          );
          void server.close();
        }
      }
    }, 20_000);
    leaseTimer.unref();
    server.addHook('onClose', () => {
      leaseClosing = true;
      clearInterval(leaseTimer);
      if (stagedCleanupTimer !== null) {
        clearInterval(stagedCleanupTimer);
        stagedCleanupTimer = null;
      }
    });
    authDb = ownedDb;
  } else {
    authDb = options.db;
    if (authDb && options.recoverSharedDb) {
      recoverProjectsAtStartup(authDb);
    }
  }
  // Fresh boot proof for the drain gate: each process stamps a new
  // boot id, so a restart is observable by the store and gate
  // release can require it.
  if (authDb) {
    setBootId(authDb, `server:${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`);
  }
  // Round-8 P2-4: the scheduler drain handle (set when the scheduler is
  // created below). The owned-db close AWAITS it — an in-flight scheduler pass
  // is drained (settled) BEFORE the database closes, so an orderly shutdown
  // never strands durable work (the pass's settlement would otherwise fail
  // against a closed database). A no-op when there is no scheduler (no auth
  // db). Fastify runs onClose hooks in registration order, so this drain runs
  // before the db closes regardless of the scheduler's own stop hook below.
  let drainRetryScheduler: () => Promise<void> = async () => {};
  server.addHook('onClose', async () => {
    await drainRetryScheduler();
    if (ownedDb !== null) {
      releaseOwnershipLease(ownedDb, `server:${process.pid}`);
      ownedDb.close();
    }
  });

  if (authDb !== null) {
    // F4.1: reconcile stale workspace reservation owners at startup —
    // held reservations whose owner process is provably dead become
    // stale (spec: "release on terminal state and reconcile stale
    // owners at startup"). F4 review #9: reconciliation is owner-aware
    // (reservations record owner_pid), so a second server sharing the
    // database never invalidates the first server's live holds. The
    // run-level recovery decisions are F6's; this only reconciles the
    // workspace ownership records. Operation-level reconciliation
    // (interrupted operations/locks) is F6.
    const reconciled = reconcileStaleReservations(authDb);
    if (reconciled.reservations > 0 || reconciled.resources > 0) {
      server.log.info(reconciled, 'Reconciled stale workspace reservation owners at startup');
    }
    // F6-4: reconcile INTERRUPTED OPERATIONS at startup — the operation-level
    // counterpart reserved above. Every in-flight operation (status intent /
    // started / recovery_required) is classified CONSERVATIVELY against the
    // live file state (confirmed-preimage / confirmed-postimage / uncertain)
    // and its recorded child-process ownership (absent / live-owned /
    // live-unowned-reused-pid / unknown). Reconciliation is a pure classifier
    // + evidence recorder: it writes only operations.reconciliation_status,
    // never replays an ambiguous file/model/command/external effect, never
    // terminates a PID it does not hold, and is idempotent across restarts.
    // Paused (partial/uncertain/unverifiable or unsafe-owner) operations keep
    // their reservation + evidence and stay blocking; the durable conflict
    // predicate (conflicts.ts) is authoritative and independent of the
    // reconciliation_status column. Failures are logged (never crash the
    // server) because the durable blocking is preserved regardless.
    try {
      const startupOps = reconcileStartupOperations(authDb);
      if (startupOps.reconciledCount > 0) {
        server.log.info(
          {
            reconciled: startupOps.reconciledCount,
            paused: startupOps.pausedOperationIds.length,
            resumable: startupOps.resumableOperationIds.length,
            heldReservations: startupOps.heldReservations,
            pendingApprovals: startupOps.pendingApprovals,
          },
          'Reconciled interrupted operations at startup (conservative classification; ambiguous work paused, never replayed)',
        );
      }
    } catch (error) {
      server.log.warn(
        { err: error },
        'Startup operation reconciliation failed (durable conflict blocking remains authoritative)',
      );
    }
    // F5 remediation slice 2 (finding 1, P1) + round 1 (P2-3): recognize
    // STRANDED worker correction handoffs at startup (the server-entry
    // contract: stranded durable work is recognized before the server is
    // returned). Reconciliation NEVER fabricates a completion (a proposal
    // from another path is not evidence the worker returned) and NEVER
    // auto-re-dispatches — every dispatched row keeps its barrier; the
    // explicit cancellation (the /worker/correction/cancel route or the
    // run-cancel boundary) is the recovery. The stranded rows are counted
    // for the log. AWAITED-synchronously before the server is returned.
    const handoffReconciliation = reconcileWorkerHandoffsOnStartup(authDb, { actor: 'system' });
    if (handoffReconciliation.stranded > 0) {
      server.log.info(
        handoffReconciliation,
        'Stranded worker correction handoffs at startup (barriers preserved — never re-dispatched; the explicit cancellation is the recovery)',
      );
    }
    // F5-5 slice 5: the LIFECYCLE-MANAGED bounded retention cleanup. At
    // startup it reconciles pending intents from a previous lifetime (a
    // deletion queued work the process may have died before sweeping),
    // AWAITED-synchronously before the server is returned (the server-entry
    // contract: stranded durable work is reconciled before requests), and
    // then on an interval for the server's WHOLE LIFE — so intents never
    // wait for another restart (the retry scheduler's K1 pattern). Passes
    // are serialized; a pass failure is logged (never crashes the server —
    // the intents stay pending and the status route surfaces them); the
    // interval is stopped on server close and unref'd (never keeps the
    // process alive). Logs carry operational counts only.
    const runRetentionCleanupPass = (): void => {
      try {
        const cleanup = reconcileRetentionCleanup(authDb, { actor: 'system' });
        if (cleanup.processed > 0) {
          server.log.info(
            {
              processed: cleanup.processed,
              completed: cleanup.completed,
              failed: cleanup.failed,
              pending: cleanup.pending,
            },
            'Reconciled retention cleanup intents',
          );
        }
      } catch (error) {
        server.log.warn({ err: error }, 'Retention cleanup pass failed (intents stay pending)');
      }
    };
    runRetentionCleanupPass();
    const retentionCleanupTimer = setInterval(
      runRetentionCleanupPass,
      RETENTION_CLEANUP_INTERVAL_MS,
    );
    retentionCleanupTimer.unref();
    server.addHook('onClose', async () => {
      clearInterval(retentionCleanupTimer);
    });
    // F5-6 slice 3: projection lifecycle — rebuild the progress-log
    // projections at startup (restart behavior: the log is a PROJECTION of
    // database state; the database history remains authoritative). Failures
    // are surfaced (logged) and never crash the server — on runtimes without
    // a verified mutation backend the writers fail closed (recorded per
    // project). Event-driven updates go through syncProjectionAfterEvents
    // (the lifecycle integration point).
    try {
      const projectionSync = await syncAllProjections(authDb);
      // Surface the project IDs and the STABLE publication/exclusion status
      // codes at the production boundary (no payloads, no host paths). Warns
      // when a publication failed OR an exclusion was refused/errored — even
      // when publication succeeded. Bookkeeping failures are never fatal.
      const startupLog = buildStartupSyncLog(projectionSync);
      if (startupLog.shouldWarn) {
        server.log.warn(
          startupLog,
          'Progress-log projection sync at startup had failures or exclusion refusals (database remains authoritative)',
        );
      }
    } catch (error) {
      server.log.warn({ err: error }, 'Progress-log projection sync at startup failed');
    }
    // F5-3 slice 4 + Round-1 K1: the LIFECYCLE-MANAGED production retry
    // scheduler. At startup it runs the recovery + resume pass (AWAITED — the
    // server-entry contract: stranded/due rows are reconciled before the
    // server is returned), and then on an interval for the server's WHOLE LIFE
    // — so a review that fails after startup, a row that becomes due shortly
    // after startup, and every follow-up chained during a pass are processed
    // without waiting for another restart (the pre-K1 code ran a SINGLE startup
    // pass only). Passes are SERIALIZED; a pass failure is logged (never
    // crashes the scheduler — the next pass retries, the pass is idempotent);
    // the interval is stopped on server close (shutdown handling) and unref'd
    // (it never keeps the process alive).
    const retryScheduler = createRetryScheduler({
      app: authDb,
      deps: {
        actor: 'system',
        // Round-1 K3: the owner-liveness predicate (tests override it to
        // simulate a dead owner; production uses real PID liveness).
        ...(options.isProcessAlive === undefined ? {} : { isProcessAlive: options.isProcessAlive }),
      },
      onPass: (resumed) => {
        // Round-1 K5: log ONLY operational counts + safe identifiers — NEVER
        // the raw result. Each redispatched outcome embeds the full
        // ReviewDispatchResult (the invocation's raw reviewer result with
        // findings + the run snapshot); serializing it here would leak review
        // content into the logs. Review content stays in its access-controlled
        // stores; the log carries the operational summary only.
        if (resumed.recovered.reconciled > 0 || resumed.resumed.considered > 0) {
          server.log.info(
            {
              recoveredConsidered: resumed.recovered.considered,
              recoveredReconciled: resumed.recovered.reconciled,
              resumedConsidered: resumed.resumed.considered,
            },
            'Resumed the persisted reviewer retry schedule',
          );
        }
      },
      onError: (err) => {
        server.log.error(
          { err },
          'The retry scheduler pass failed (the pass is idempotent; the next pass retries)',
        );
      },
    });
    await retryScheduler.start();
    // Round-8 P2-4: the owned-db close hook (above) AWAITS this drain — stop()
    // stops new ticks and awaits the in-flight pass before the database closes.
    drainRetryScheduler = (): Promise<void> => retryScheduler.stop();
    server.addHook('onClose', async () => {
      await retryScheduler.stop();
    });
    await server.register(authRoutes, {
      db: authDb,
      rateLimiter: options.rateLimiter ?? new LoginRateLimiter(),
      cookieSecure: options.cookieSecure ?? false,
      sessionDeps: options.sessionDeps,
    });
    // F2 board API: every route is session-guarded, so the board shares
    // the auth database (and is absent when there is no account store).
    await server.register(boardRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    // F3 provider settings: same session-guarded shape as the board.
    await server.register(launchRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    await server.register(providerRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
      cliProbes: options.cliProbeEvidence ?? collectDefaultCliProbeEvidence,
    });
    // F3 runs: the run lifecycle surface (plan/decisions/questions/
    // cancel/resume) — same session-guarded shape.
    await server.register(runRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    // F5-4 metrics API (read-only): the durable-state projections
    // behind the session guard (slice 7).
    await server.register(metricsRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    // F6-5 recovery view (read-only): durable recovery status behind
    // the session guard; recovery actions stay on their guarded routes.
    await server.register(recoveryRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    // P09 operations (read-only): Coordinator active/waiting/recovery view.
    await server.register(operationsRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    // M2 S3/S4: opt-in Git permissions and routing/assistance routes.
    if (options.s3s4StateDir) {
      await server.register(s3s4Routes, {
        stateDir: options.s3s4StateDir,
        assistanceConfig: options.s3s4Assistance?.config ?? { assistanceEnabled: false },
        provider: options.s3s4Assistance?.provider,
        deliverToLocalWorker: options.s3s4Assistance?.deliverToLocalWorker,
        verifyReceipt: options.s3s4Assistance?.verifyReceipt,
        budgetReader: options.s3s4Assistance?.config.budgetReader,
        drainBlocked: () => isDraining(authDb),
        db: authDb,
        repositoryRegistry: {
          resolve(repoId: string) {
            const row = authDb
              .statement<{ id: number; root_path: string }>(
                'SELECT id, root_path FROM projects WHERE CAST(id AS TEXT) = ? LIMIT 1',
              )
              .get(repoId);
            return row ? { repoId: String(row.id), worktreePath: row.root_path } : undefined;
          },
        },
        guard: requireSession(authDb, options.sessionDeps),
        actorResolver: (request) => {
          const token = request.cookies[SESSION_COOKIE_NAME];
          if (!token) {
            return undefined;
          }
          const verification = verifySession(authDb, token, options.sessionDeps);
          return verification.valid ? `account:${verification.session.accountId}` : undefined;
        },
      });
    }
    // M1-5 integration: session-guarded acceptance and F6 apply.
    await server.register(integrationRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    // P08 D3a: per-task text history and drafts.
    await server.register(conversationRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    await server.register(attachmentRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    await server.register(preferenceRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    await server.register(hostRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    await server.register(catalogueRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
    await server.register(agentsTeamsRoutes, { db: authDb, sessionDeps: options.sessionDeps });
    await server.register(lifecycleRoutes, {
      db: authDb,
      sessionDeps: options.sessionDeps,
    });
  }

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

  return server;
}

// ---------------------------------------------------------------------------
// Process entry (F0 review item 7): startup, shutdown and main-module
// detection are testable, injected code — the entry file is no longer
// excluded from coverage. The only statement that runs exclusively in a
// real process is the isMainModule() guard at the bottom; the compiled
// entry itself is exercised by `npm run smoke:dist` on all platforms.
// ---------------------------------------------------------------------------

/** True when this module was launched directly as the process entry. */
export function isMainModule(): boolean {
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

export interface StartServerOptions {
  /** Bind port override (tests use an OS-assigned free port). */
  port?: number;
  /** Bind host override (defaults to the explicit loopback bind from config). */
  host?: string;
  /** Database for the auth routes (see CreateServerOptions.db). */
  db?: AppDatabase | null;
  /** Database path when `db` is unset (default: config.dbPath). */
  dbPath?: string;
}

/**
 * Create the server, bind an explicit loopback address and start
 * listening. config.parseConfig has already rejected non-loopback HOST
 * values in every mode; the HTTP Host/Origin checks stay independent of
 * the binding.
 */
export async function startServer(options: StartServerOptions = {}): Promise<FastifyInstance> {
  const server = await createServer({ db: options.db, dbPath: options.dbPath });
  const bindHost = options.host ?? explicitBindAddress(config.host);
  const port = options.port ?? config.port;
  await server.listen({ port, host: bindHost });
  logger.info(`Server listening on http://${bindHost}:${port}`);
  return server;
}

export type ExitFn = (code: number) => void;

export interface ShutdownDeps {
  /** Process-exit override (tests inject a spy instead of exiting). */
  exit?: ExitFn;
}

/**
 * Graceful shutdown: stop accepting connections, let in-flight requests
 * finish, then exit. (F6 extends this with interrupted-work
 * reconciliation; F0 only needs clean process termination.) A second
 * signal while shutting down is ignored.
 */
export function createShutdownHandler(
  server: FastifyInstance,
  deps: ShutdownDeps = {},
): (signal: NodeJS.Signals) => void {
  const exit: ExitFn =
    deps.exit ??
    ((code: number): void => {
      process.exit(code);
    });
  let shuttingDown = false;
  return (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutdown signal received; closing server');
    server
      .close()
      .then(() => {
        logger.info('Server closed; exiting');
        exit(0);
      })
      .catch((err: unknown) => {
        logger.error({ err }, 'Error during shutdown');
        exit(1);
      });
  };
}

/**
 * Install SIGINT/SIGTERM shutdown handlers. Returns a disposer that
 * removes them again (tests use it to avoid polluting the runner's
 * process listeners).
 */
export function installShutdownHandlers(
  server: FastifyInstance,
  deps: ShutdownDeps = {},
): () => void {
  const handler = createShutdownHandler(server, deps);
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return () => {
    process.off('SIGINT', handler);
    process.off('SIGTERM', handler);
  };
}

export interface RunMainDeps {
  start?: () => Promise<FastifyInstance>;
  install?: (server: FastifyInstance, deps: ShutdownDeps) => () => void;
  exit?: ExitFn;
}

/**
 * Process entry sequence: start the server, install shutdown handlers.
 * Failures are logged and exit non-zero. Returns the started server
 * (undefined when startup failed) so tests can close it. Every side
 * effect is injectable, so this is fully testable
 * (tests/integration/server-entry.test.ts).
 */
export async function runMain(deps: RunMainDeps = {}): Promise<FastifyInstance | undefined> {
  const start = deps.start ?? ((): Promise<FastifyInstance> => startServer());
  const install = deps.install ?? installShutdownHandlers;
  const exit: ExitFn =
    deps.exit ??
    ((code: number): void => {
      process.exit(code);
    });
  try {
    const server = await start();
    install(server, { exit });
    return server;
  } catch (err) {
    logger.error(err);
    exit(1);
    return undefined;
  }
}

// Start server if running directly
if (isMainModule()) {
  void runMain();
}
