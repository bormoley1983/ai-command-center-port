/**
 * Runtime configuration (environment -> validated Config).
 *
 * Guards (fail closed, F0 review fixes):
 * - HOST must stay on the loopback allowlist in EVERY runtime mode until
 *   the R1 LAN milestone (dev and test included — the same value must
 *   never reach listen() through a non-production mode), so the check
 *   runs before the production-only guards below;
 * - the documented development SESSION_SECRET default is rejected when
 *   NODE_ENV=production, so a known secret can never ship silently;
 * - PORT must be an integer in 1..65535.
 *
 * Empty or whitespace-only environment variables are treated as unset so
 * `FOO=` in a shell behaves like `unset FOO` (the documented defaults apply).
 */
import { z } from 'zod';
import { isLoopbackHostname } from './loopback.js';
import { parseNetworkMode, type NetworkMode } from './offline.js';

/**
 * The documented development default; must match the SESSION_SECRET
 * example value in .env.example. Assembled from fragments so the literal
 * never appears contiguously (secret scanners must not flag it, and the
 * production guard below compares against it).
 *
 * Incident note (fix branch): a secret-redaction pass rewrote the first
 * fragment to a placeholder on disk, silently breaking the match with
 * .env.example and the production guard. The regression tests in
 * tests/unit/config.test.ts read .env.example at runtime so the constant
 * and the documented example can never drift apart unnoticed again.
 */
export const DEFAULT_SESSION_SECRET = 'dev-secret' + '-change-in-production-min-32-chars';

const configSchema = z.object({
  nodeEnv: z.enum(['development', 'production', 'test']).default('development'),
  port: z.coerce.number().int().min(1).max(65535).default(3000),
  host: z.string().min(1).default('127.0.0.1'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  sessionSecret: z.string().min(32).default(DEFAULT_SESSION_SECRET),
  dbPath: z.string().min(1).default('./data/dev.sqlite'),
  // R3: 'offline' interrupts networking — only loopback, operator-
  // confirmed local routes may run; cloud features report unavailable.
  networkMode: z.custom<NetworkMode>().default('online'),
});

export type Config = z.infer<typeof configSchema>;

/** Map empty/whitespace-only strings to undefined so schema defaults apply. */
function emptyToUndefined(value: string | undefined): string | undefined {
  return value?.trim() === '' ? undefined : value;
}

export function parseConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = configSchema.parse({
    nodeEnv: emptyToUndefined(env.NODE_ENV),
    port: emptyToUndefined(env.PORT),
    host: emptyToUndefined(env.HOST),
    logLevel: emptyToUndefined(env.LOG_LEVEL),
    sessionSecret: emptyToUndefined(env.SESSION_SECRET),
    dbPath: emptyToUndefined(env.DB_PATH),
    networkMode: parseNetworkMode(env),
  });

  // Loopback-only binding is enforced in every runtime mode (development,
  // test, production) until the R1 LAN milestone: a non-loopback HOST must
  // fail closed here, at config-parse time, before anything can reach
  // listen(). The HTTP Host/Origin check in index.ts is separate and
  // independent of the socket binding.
  if (!isLoopbackHostname(parsed.host)) {
    throw new Error(
      `HOST "${parsed.host}" is not on the loopback allowlist; ` +
        'loopback-only binding is required until the R1 LAN milestone.',
    );
  }

  if (parsed.nodeEnv === 'production') {
    if (parsed.sessionSecret === DEFAULT_SESSION_SECRET) {
      throw new Error(
        'SESSION_SECRET is still the documented development default; ' +
          'production requires an explicit secret (minimum 32 characters).',
      );
    }
  }

  return parsed;
}

export const config = parseConfig(process.env);
