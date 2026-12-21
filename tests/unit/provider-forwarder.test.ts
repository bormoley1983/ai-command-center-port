import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

const scriptPath = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'scripts',
  'provider-forwarder.mjs',
);

/** Local HTTPS upstream with a self-signed certificate: untrusted
 * unless its CA is supplied via ACC_FORWARDER_CA_FILE. Hermetic —
 * no internet access needed. */
const certDir = mkdtempSync(join(tmpdir(), 'forwarder-cert-'));
const keyPath = join(certDir, 'key.pem');
const certPath = join(certDir, 'cert.pem');
// OpenSSL is a test-only fixture dependency (self-signed cert for
// the loopback HTTPS upstream). Where it is unavailable the HTTPS
// cases are skipped rather than failing collection.
let opensslAvailable = true;
try {
  execFileSync('openssl', ['version'], { stdio: 'ignore' });
} catch {
  opensslAvailable = false;
}
if (!opensslAvailable) {
  rmSync(certDir, { recursive: true, force: true });
}
if (opensslAvailable) {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
}
const upstream = opensslAvailable
  ? createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    })
  : undefined;
if (upstream !== undefined) {
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
}
const upstreamPort = (upstream?.address() as { port: number } | undefined)?.port ?? 0;
const upstreamUrl = `https://127.0.0.1:${upstreamPort}`;

afterAll(async () => {
  if (upstream !== undefined) {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
  rmSync(certDir, { recursive: true, force: true });
});

function childEnv(env: Record<string, string>): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...process.env, ...env };
  delete merged.ACC_FORWARDER_CA_FILE;
  delete merged.ACC_FORWARDER_INSECURE_TEST;
  return { ...merged, ...env };
}

async function startForwarder(env: Record<string, string>): Promise<{
  port: number;
  stop: () => Promise<void>;
}> {
  const port = 23000 + Math.floor(Math.random() * 4000);
  const child = spawn(process.execPath, [scriptPath, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv(env),
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('forwarder not ready')), 15_000);
    child.stdout.on('data', (chunk: Buffer) => {
      if (String(chunk).includes(`FORWARDER_READY ${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`forwarder exited early with code ${code}`));
    });
  });
  return {
    port,
    stop: async (): Promise<void> => {
      child.kill();
      await once(child, 'exit').catch(() => undefined);
    },
  };
}

// These two need no HTTPS fixture, so they run even without OpenSSL.
describe('provider forwarder TLS policy (no cert fixture needed)', () => {
  it('rejects plaintext http upstreams', async () => {
    const child = spawn(process.execPath, [scriptPath, '--port', '23999'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: childEnv({ ACC_E2E_FORWARDER_UPSTREAM: 'http://192.168.100.49:4000' }),
    });
    const [code] = await once(child, 'exit');
    expect(code).toBe(2);
  });

  it('keeps verification on by default (untrusted self-signed cert -> 502)', async () => {
    const handle = await startForwarder({ ACC_E2E_FORWARDER_UPSTREAM: upstreamUrl });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/v1/models`, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.status).toBe(502);
    } finally {
      await handle.stop();
    }
  }, 20_000);

  it('has no insecure override: ACC_FORWARDER_INSECURE_TEST is ignored', async () => {
    const handle = await startForwarder({
      ACC_E2E_FORWARDER_UPSTREAM: upstreamUrl,
      ACC_FORWARDER_INSECURE_TEST: '1',
    });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/v1/models`, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.status).toBe(502);
    } finally {
      await handle.stop();
    }
  }, 20_000);

  it('trusts the upstream when ACC_FORWARDER_CA_FILE names its CA', async () => {
    const handle = await startForwarder({
      ACC_E2E_FORWARDER_UPSTREAM: upstreamUrl,
      ACC_FORWARDER_CA_FILE: certPath,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/v1/models`, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ ok: true });
    } finally {
      await handle.stop();
    }
  }, 20_000);

  it('exits 2 when ACC_FORWARDER_CA_FILE is not readable', async () => {
    const child = spawn(process.execPath, [scriptPath, '--port', '23998'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: childEnv({
        ACC_E2E_FORWARDER_UPSTREAM: upstreamUrl,
        ACC_FORWARDER_CA_FILE: join(certDir, 'missing.pem'),
      }),
    });
    const [code] = await once(child, 'exit');
    expect(code).toBe(2);
  });
});

describe.skipIf(!opensslAvailable)('provider forwarder TLS policy (HTTPS fixture)', () => {
  it('keeps verification on by default (untrusted self-signed cert -> 502)', async () => {
    const handle = await startForwarder({ ACC_E2E_FORWARDER_UPSTREAM: upstreamUrl });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/v1/models`, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.status).toBe(502);
    } finally {
      await handle.stop();
    }
  }, 20_000);

  it('has no insecure override: ACC_FORWARDER_INSECURE_TEST is ignored', async () => {
    const handle = await startForwarder({
      ACC_E2E_FORWARDER_UPSTREAM: upstreamUrl,
      ACC_FORWARDER_INSECURE_TEST: '1',
    });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/v1/models`, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.status).toBe(502);
    } finally {
      await handle.stop();
    }
  }, 20_000);

  it('trusts the upstream when ACC_FORWARDER_CA_FILE names its CA', async () => {
    const handle = await startForwarder({
      ACC_E2E_FORWARDER_UPSTREAM: upstreamUrl,
      ACC_FORWARDER_CA_FILE: certPath,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/v1/models`, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ ok: true });
    } finally {
      await handle.stop();
    }
  }, 20_000);
});
