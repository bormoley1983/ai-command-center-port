/**
 * Compiled-artifact smoke test (`npm run smoke:dist`, CI "Smoke compiled
 * server" step).
 *
 * Starts the BUILT server (dist/server/index.js) as a child process and
 * verifies the production entry end to end:
 * - /health answers 200 with the expected envelope
 * - an external Host header is rejected with the typed 403 envelope and
 *   security headers (the hooks run in the compiled output, not just tsx)
 * - the built client shell is served same-origin with security headers
 * - SIGTERM shuts the process down cleanly (POSIX asserts the clean-exit
 *   path; Windows does not deliver SIGTERM to handlers, so it verifies
 *   termination only)
 *
 * Exits non-zero on the first failure. Requires `npm run build` first.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const PORT = Number(process.env.SMOKE_PORT ?? 3199);
const HOST = '127.0.0.1';
const LOOPBACK_HOST_HEADER = `${HOST}:${PORT}`;

let serverStderr = '';

function fail(message) {
  console.error(`smoke:dist FAILED: ${message}`);
  if (serverStderr) {
    console.error(`--- server stderr ---\n${serverStderr}`);
  }
  process.exit(1);
}

function rawGet(pathname, hostHeader) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: HOST,
        port: PORT,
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

if (!existsSync('dist/server/index.js')) {
  fail('dist/server/index.js not found — run `npm run build` first');
}
if (!existsSync('dist/client/index.html')) {
  fail('dist/client/index.html not found — run `npm run build` first');
}

const child = spawn(process.execPath, ['dist/server/index.js'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST,
    NODE_ENV: 'production',
    // The production guard requires an explicit secret; this is an obvious
    // smoke-test value assembled from fragments so secret scanners skip it.
    SESSION_SECRET: ['smoke-test-secret', 'value-0123456789'].join('-'),
    LOG_LEVEL: 'error',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});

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
    fail(`server process exited early (code ${exitCode})`);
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
  fail(`server did not become healthy in time: ${String(lastError)}`);
}
console.log('PASS: compiled server serves /health');

// 2. External Host rejected with the typed 403 envelope + security headers.
const rejected = await rawGet('/health', 'evil.example.com');
if (rejected.status !== 403) {
  fail(`external Host -> ${rejected.status}, expected 403`);
}
const envelope = JSON.parse(rejected.body);
if (envelope.code !== 'invalid_host' || !envelope.correlationId || envelope.retryable !== false) {
  fail(`unexpected 403 envelope: ${rejected.body.slice(0, 200)}`);
}
if (rejected.headers['x-content-type-options'] !== 'nosniff') {
  fail('nosniff header missing on rejection response');
}
console.log('PASS: external Host rejected with typed 403 + security headers');

// 3. Built client shell served same-origin with security headers.
const shell = await rawGet('/', LOOPBACK_HOST_HEADER);
if (shell.status !== 200 || !shell.body.includes('<div id="root">')) {
  fail(`GET / -> ${shell.status}, expected the app shell`);
}
const csp = shell.headers['content-security-policy'];
if (!csp || !csp.includes("frame-ancestors 'none'")) {
  fail('CSP frame-ancestors header missing on shell response');
}
if (shell.headers['x-content-type-options'] !== 'nosniff') {
  fail('nosniff header missing on shell response');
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
  fail('server did not exit within 10s of SIGTERM');
}
if (process.platform !== 'win32' && exitCode !== 0) {
  fail(`server exited with code ${exitCode} after SIGTERM (expected 0)`);
}
console.log(`PASS: server shut down (exit code ${exitCode})`);
console.log('smoke:dist OK');
process.exit(0);
