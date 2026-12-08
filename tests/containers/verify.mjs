// Run only with a working Docker daemon. Uses a unique Compose project and
// removes only its own containers and volume, including on failure.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const project = `acc-container-check-${randomBytes(6).toString('hex')}`;
const env = {
  ...process.env,
  SESSION_SECRET: randomBytes(32).toString('hex'),
  ACC_LITELLM_API_KEY: '',
};
const compose = (...args) =>
  execFileSync('docker', ['compose', '-p', project, ...args], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
const statusWithHost = (port, host) =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/health', headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};

try {
  // Override the host port with a dynamically assigned loopback port so the
  // test never uses or alters an existing app instance.
  // Compose merges ports, so the test uses a separately generated override
  // with the !override tag to remove the default mapping.
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'acc-compose-'));
  const file = join(dir, 'override.yaml');
  writeFileSync(file, 'services:\n  app:\n    ports: !override\n      - "127.0.0.1::8080"\n');
  const run = (...args) => compose('-f', resolve('compose.yaml'), '-f', file, ...args);
  try {
    run('up', '-d', '--build');
    const address = run('port', 'app', '8080').trim();
    const port = Number(address.split(':').at(-1));
    check(port > 0, `No published port: ${address}`);
    const url = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${url}/health`);
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {
        /* starting */
      }
      await delay(500);
    }
    check(ready, 'Container did not become ready');
    check((await fetch(`${url}/`)).ok, 'Client shell unavailable');
    check((await statusWithHost(port, 'evil.example')) === 403, 'External Host was not rejected');
    check(
      (await fetch(`${url}/health`, { headers: { origin: 'http://evil.example' } })).status === 403,
      'Cross-origin request was not rejected',
    );
    const sqlite =
      "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/app/data/app.sqlite');d.exec('CREATE TABLE IF NOT EXISTS container_check(value TEXT); DELETE FROM container_check; INSERT INTO container_check VALUES (\\'persisted\\')');d.close()";
    run('exec', '-T', 'app', 'node', '-e', sqlite);
    run('down', '--remove-orphans');
    run('up', '-d');
    const verify =
      "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/app/data/app.sqlite');if(d.prepare('SELECT value FROM container_check').get().value!=='persisted')process.exit(1);d.close()";
    run('exec', '-T', 'app', 'node', '-e', verify);
    console.log('Container startup, guards and database persistence passed.');
  } catch (error) {
    try {
      console.error(run('logs', '--no-color', 'app', 'proxy'));
    } catch {
      // Preserve the original failure if logs are unavailable.
    }
    throw error;
  } finally {
    try {
      run('down', '-v', '--remove-orphans', '--rmi', 'local');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
} catch (error) {
  console.error('Container check failed:', error.message);
  process.exitCode = 1;
}
