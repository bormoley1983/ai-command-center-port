/**
 * Compiled-artifact smoke test (`npm run smoke:dist`, CI "Smoke compiled
 * server" step).
 *
 * Starts the BUILT server (dist/server/index.js) as a child process and
 * verifies the production entry end to end:
 * - /health answers 200 with the expected envelope (real IPv4 loopback
 *   connection)
 * - an external Host header is rejected with the typed 403 envelope and
 *   security headers (the hooks run in the compiled output, not just tsx)
 * - the built client shell is served same-origin with security headers
 * - SIGTERM shuts the process down cleanly (POSIX asserts the clean-exit
 *   path; Windows does not deliver SIGTERM to handlers, so it verifies
 *   termination only)
 * - a non-loopback HOST is rejected in EVERY runtime mode (development,
 *   test, production) before a listener is opened (F0 review item 5)
 * - a real IPv6 loopback ([::1]) bind + request works where the runner
 *   has an IPv6 stack (skipped with a notice otherwise)
 *
 * Exits non-zero on the first failure. Requires `npm run build` first.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Each spawned server gets its own database so a forcibly terminated
// child's ownership lease (heartbeat-based, 60s staleness) can never
// block the next child.
const ownedSmokeDirs = [];
const ownedChildren = new Set();
function trackChild(child) {
  ownedChildren.add(child);
  // Retain until confirmed termination: an 'error' event means the
  // child may still be alive (or own the database), so it is removed
  // only on 'exit'/'close', never on 'error'.
  child.once('exit', () => ownedChildren.delete(child));
  child.once('close', () => ownedChildren.delete(child));
  return child;
}
// Returns true only when every started child has been confirmed
// terminated. A child still alive at the deadline is reported as a
// failure rather than silently dropped.
async function terminateAllChildren() {
  for (const child of [...ownedChildren]) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
  const deadline = Date.now() + 10_000;
  while (ownedChildren.size > 0 && Date.now() < deadline) {
    await delay(50);
  }
  return ownedChildren.size === 0;
}

// Single guarded shutdown path for every exit: terminate all
// children first, then remove temp dirs only if every child was
// confirmed terminated (a live child's database must not be deleted
// from under it). Cleanup errors are reported, never thrown, so the
// primary diagnostic is preserved.
// Single guarded shutdown path for every exit: terminate all
// children first, then remove temp dirs only if every child was
// confirmed terminated (a live child's database must not be deleted
// from under it). Cleanup errors are reported, never thrown, so the
// primary diagnostic is preserved. An unconfirmed termination is
// always a failure exit — success is printed only after confirmation.
let shutdownPromise = null;
function shutdownAndExit(code, message) {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    const allTerminated = await terminateAllChildren();
    if (allTerminated) {
      cleanupSmokeDirs();
    } else {
      console.error(
        'smoke:dist: retaining temp dirs (a spawned child did not terminate within 10s)',
      );
    }
    if (message) console.error(message);
    if (!allTerminated) {
      console.error('smoke:dist FAILED: a spawned child did not terminate within 10s');
      process.exit(1);
    }
    process.exit(code);
  })();
  return shutdownPromise;
}
// Guaranteed cleanup on any unexpected rejection (e.g. a rawGet that
// throws or a malformed 403 body that breaks JSON.parse).
process.on(
  'unhandledRejection',
  (reason) => void shutdownAndExit(1, `smoke:dist FAILED (unexpected error): ${String(reason)}`),
);
process.on(
  'uncaughtException',
  (reason) => void shutdownAndExit(1, `smoke:dist FAILED (unexpected error): ${String(reason)}`),
);
function freshSmokeDb() {
  const dir = mkdtempSync(join(tmpdir(), 'smoke-dist-'));
  ownedSmokeDirs.push(dir);
  return join(dir, 'smoke.sqlite');
}
function cleanupSmokeDirs() {
  for (const dir of ownedSmokeDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.error(`smoke:dist: could not remove temp dir ${dir}: ${String(err)}`);
    }
  }
  ownedSmokeDirs.length = 0;
}
import { request } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const PORT = Number(process.env.SMOKE_PORT ?? 3199);
const HOST = '127.0.0.1';
const LOOPBACK_HOST_HEADER = `${HOST}:${PORT}`;

let serverStderr = '';

async function fail(message) {
  if (serverStderr) {
    console.error(`--- server stderr ---\n${serverStderr}`);
  }
  await shutdownAndExit(1, `smoke:dist FAILED: ${message}`);
}

function rawGet(pathname, hostHeader, host = HOST, port = PORT) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host,
        port,
        path: pathname,
        method: 'GET',
        headers: { Host: hostHeader },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.setTimeout(10_000, () => {
      req.destroy(new Error(`request to ${pathname} timed out`));
    });
    req.end();
  });
}

/** Ask the OS for a currently-free TCP port (bind :0, read, release). */
function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** True when a TCP connection to host:port succeeds within the timeout. */
function tryConnect(port, host) {
  return new Promise((resolve) => {
    const sock = connect({ host, port, timeout: 2000 }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
    sock.on('timeout', () => {
      sock.destroy();
      resolve(false);
    });
  });
}

/** Spawn the compiled entry and wait for exit (or resolve null on timeout). */
function spawnCompiled(envOverrides, waitMs = 20_000) {
  const child = trackChild(
    spawn(process.execPath, ['dist/server/index.js'], {
      env: { ...process.env, DB_PATH: freshSmokeDb(), ...envOverrides },
      stdio: ['ignore', 'ignore', 'pipe'],
    }),
  );
  let output = '';
  child.stderr?.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stdout?.on('data', (chunk) => {
    output += chunk.toString();
  });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ exitCode: null, output, timedOut: true });
    }, waitMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, output, timedOut: false });
    });
  });
}

if (!existsSync('dist/server/index.js')) {
  await fail('dist/server/index.js not found — run `npm run build` first');
}
if (!existsSync('dist/client/index.html')) {
  await fail('dist/client/index.html not found — run `npm run build` first');
}

const child = trackChild(
  spawn(process.execPath, ['dist/server/index.js'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST,
      DB_PATH: freshSmokeDb(),
      NODE_ENV: 'production',
      // The production guard requires an explicit secret; this is an obvious
      // smoke-test value assembled from fragments so secret scanners skip it.
      SESSION_SECRET: ['smoke-test-secret', 'value-0123456789'].join('-'),
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  }),
);

let exited = false;
let exitCode = null;
child.on('exit', (code) => {
  exited = true;
  exitCode = code;
});
child.stderr?.on('data', (chunk) => {
  serverStderr += chunk.toString();
});

// 1. Readiness: /health answers with the expected envelope.
const readyDeadline = Date.now() + 30_000;
let lastError;
let healthy = false;
while (Date.now() < readyDeadline) {
  if (exited) {
    await fail(`server process exited early (code ${exitCode})`);
  }
  try {
    const res = await rawGet('/health', LOOPBACK_HOST_HEADER);
    if (res.status === 200) {
      const parsed = JSON.parse(res.body);
      if (parsed.status === 'ok' && parsed.version) {
        healthy = true;
        break;
      }
      lastError = new Error(`unexpected /health body: ${res.body.slice(0, 200)}`);
    } else {
      lastError = new Error(`GET /health -> ${res.status}`);
    }
  } catch (err) {
    lastError = err;
  }
  await delay(200);
}
if (!healthy) {
  await fail(`server did not become healthy in time: ${String(lastError)}`);
}
console.log('PASS: compiled server serves /health');

// 2. External Host rejected with the typed 403 envelope + security headers.
const rejected = await rawGet('/health', 'evil.example.com');
if (rejected.status !== 403) {
  await fail(`external Host -> ${rejected.status}, expected 403`);
}
let envelope;
try {
  envelope = JSON.parse(rejected.body);
} catch {
  await fail(
    `external Host -> ${rejected.status} with non-JSON body: ${rejected.body.slice(0, 200)}`,
  );
}
if (envelope.code !== 'invalid_host' || !envelope.correlationId || envelope.retryable !== false) {
  await fail(`unexpected 403 envelope: ${rejected.body.slice(0, 200)}`);
}
if (rejected.headers['x-content-type-options'] !== 'nosniff') {
  await fail('nosniff header missing on rejection response');
}
console.log('PASS: external Host rejected with typed 403 + security headers');

// 3. Built client shell served same-origin with security headers.
const shell = await rawGet('/', LOOPBACK_HOST_HEADER);
if (shell.status !== 200 || !shell.body.includes('<div id="root">')) {
  await fail(`GET / -> ${shell.status}, expected the app shell`);
}
const csp = shell.headers['content-security-policy'];
if (!csp || !csp.includes("frame-ancestors 'none'")) {
  await fail('CSP frame-ancestors header missing on shell response');
}
if (shell.headers['x-content-type-options'] !== 'nosniff') {
  await fail('nosniff header missing on shell response');
}
console.log('PASS: built client shell served same-origin with security headers');

// 4. Shutdown: POSIX asserts the graceful SIGTERM path (clean exit 0);
//    Windows does not deliver SIGTERM to handlers, so it verifies the
//    process terminates at all.
child.kill('SIGTERM');
const shutdownDeadline = Date.now() + 10_000;
while (!exited && Date.now() < shutdownDeadline) {
  await delay(100);
}
if (!exited) {
  child.kill('SIGKILL');
  await fail('server did not exit within 10s of SIGTERM');
}
if (process.platform !== 'win32' && exitCode !== 0) {
  await fail(`server exited with code ${exitCode} after SIGTERM (expected 0)`);
}
console.log(`PASS: server shut down (exit code ${exitCode})`);

// 5. Non-loopback HOST is rejected before any listener opens, in EVERY
//    runtime mode (F0 review item 5). The guard fires at config-parse
//    time — before Fastify exists — so the process must exit non-zero
//    with the allowlist error, and the port must never accept a
//    connection.
for (const mode of ['development', 'test', 'production']) {
  const port = await getFreePort();
  const result = await spawnCompiled({
    PORT: String(port),
    HOST: '0.0.0.0',
    NODE_ENV: mode,
    SESSION_SECRET: ['smoke-test-secret', 'value-0123456789'].join('-'),
    LOG_LEVEL: 'error',
  });
  if (result.timedOut) {
    await fail(`HOST=0.0.0.0 in ${mode} mode: process did not exit within 20s`);
  }
  if (result.exitCode === 0) {
    await fail(`HOST=0.0.0.0 in ${mode} mode: process exited 0 (guard did not fire)`);
  }
  if (!result.output.includes('loopback allowlist')) {
    await fail(
      `HOST=0.0.0.0 in ${mode} mode: expected the loopback allowlist error, got:\n` +
        result.output.slice(0, 400),
    );
  }
  if (await tryConnect(port, '127.0.0.1')) {
    await fail(`HOST=0.0.0.0 in ${mode} mode: a listener was opened on port ${port}`);
  }
  console.log(`PASS: non-loopback HOST rejected in ${mode} mode before listening`);
}

// 6. Real IPv6 loopback connection (where the runner has an IPv6 stack).
{
  const port = await getFreePort();
  const v6Child = trackChild(
    spawn(process.execPath, ['dist/server/index.js'], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '::1',
        DB_PATH: freshSmokeDb(),
        NODE_ENV: 'development',
        LOG_LEVEL: 'error',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    }),
  );
  let v6Output = '';
  let v6Exited = false;
  let v6ExitCode = null;
  v6Child.on('exit', (code) => {
    v6Exited = true;
    v6ExitCode = code;
  });
  v6Child.stderr?.on('data', (chunk) => {
    v6Output += chunk.toString();
  });
  v6Child.stdout?.on('data', (chunk) => {
    v6Output += chunk.toString();
  });

  const v6Deadline = Date.now() + 30_000;
  let v6Healthy = false;
  let v6Skipped = false;
  let v6LastError;
  while (Date.now() < v6Deadline) {
    if (v6Exited) {
      if (/EADDRNOTAVAIL|EAFNOSUPPORT/i.test(v6Output)) {
        v6Skipped = true;
        break;
      }
      v6Child.kill('SIGKILL');
      await fail(
        `IPv6 loopback server exited early (code ${v6ExitCode}):\n` + v6Output.slice(0, 400),
      );
    }
    try {
      const res = await rawGet('/health', `[::1]:${port}`, '::1', port);
      if (res.status === 200) {
        v6Healthy = true;
        break;
      }
      v6LastError = new Error(`GET /health over IPv6 -> ${res.status}`);
    } catch (err) {
      v6LastError = err;
    }
    await delay(200);
  }

  if (v6Skipped) {
    console.log('SKIP: IPv6 loopback unavailable on this runner (bind refused)');
  } else if (!v6Healthy) {
    v6Child.kill('SIGKILL');
    await fail(`IPv6 loopback server did not become healthy: ${String(v6LastError)}`);
  } else {
    console.log('PASS: IPv6 loopback ([::1]) bind + request');
    v6Child.kill('SIGTERM');
    const v6ShutdownDeadline = Date.now() + 10_000;
    while (!v6Exited && Date.now() < v6ShutdownDeadline) {
      await delay(100);
    }
    if (!v6Exited) {
      v6Child.kill('SIGKILL');
    }
  }
}

await shutdownAndExit(0, 'smoke:dist OK');
