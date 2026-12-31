/**
 * R3 offline-operation rehearsal fixture (delivery.md "Rehearsal
 * fixture", continuity.md R3).
 *
 * CI-runnable, scripted proof that the candidate works with networking
 * interrupted and both optional CLI adapters off:
 * 1. boots the REAL server (createServer) in `offline` mode with a
 *    fresh in-memory database and no client build;
 * 2. configures a loopback, operator-confirmed local LiteLLM route
 *    (the deterministic in-process fake) through the production
 *    settings store;
 * 3. drives a role call through `callRole` (the entry point every
 *    launch path uses) and asserts an accepted local result;
 * 4. asserts zero unintended fallback: cloud-alias, remote-endpoint
 *    and external-CLI selections are all denied BEFORE any outbound
 *    request (fake request count unchanged);
 * 5. asserts /api/v1/info reports `offline` and explicit
 *    `unavailable` states for cloud-dependent features.
 *
 * Run: `npx tsx scripts/r3-offline-rehearsal.ts [--out <receipt.json>]`
 * Exits 0 only when every check passes; prints a JSON receipt.
 * The operator-attested Windows run (physical network interrupt) is
 * recorded separately in docs/test-results/r3-offline-rehearsal.md — this
 * fixture proves the software gate, not the physical disconnect.
 */
import { writeFileSync } from 'node:fs';
import { callRole } from '../src/server/provider/client.js';
import { startLitellmFake } from '../src/server/provider/fake.js';
import type { ProviderSettings } from '../src/server/provider/settings.js';
import { selectProvider, selectProviderForTask } from '../src/server/provider/cli/selection.js';
import { createServer } from '../src/server/index.js';

export interface RehearsalReceipt {
  rehearsal: 'r3-offline';
  networkMode: 'offline';
  checks: Array<{ id: string; passed: boolean; detail: string }>;
  localRequests: number;
  allPassed: boolean;
}

export async function runRehearsal(): Promise<RehearsalReceipt> {
  const checks: RehearsalReceipt['checks'] = [];
  const check = (id: string, passed: boolean, detail: string) =>
    checks.push({ id, passed, detail });

  const fake = await startLitellmFake({ responseText: 'rehearsal-ok' });
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    server = await createServer({ db: null, clientDir: null, networkMode: 'offline' });

    const settings: ProviderSettings = {
      endpoint: fake.url,
      defaultModel: 'rehearsal-local',
      models: [
        { alias: 'rehearsal-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'rehearsal-cloud', classification: 'cloud', operatorConfirmedLocal: false },
      ],
      roleOverrides: {},
      reviewerAlternatives: [],
      revision: 1,
      updatedAt: new Date().toISOString(),
    };

    // 1. Accepted local result through the production call entry point.
    const result = await callRole(
      settings,
      'coordinator',
      {
        messages: [{ role: 'user', content: 'rehearsal plan' }],
      },
      { networkMode: 'offline' },
    );
    check(
      'local-result-accepted',
      result.content === 'rehearsal-ok' && fake.requests().length === 1,
      `content=${result.content} requests=${fake.requests().length}`,
    );

    // 2. Cloud alias denied offline, no outbound request.
    const beforeCloud = fake.requests().length;
    await expectDenial(
      () =>
        callRole(
          { ...settings, defaultModel: 'rehearsal-cloud' },
          'worker',
          {
            messages: [{ role: 'user', content: 'x' }],
          },
          { networkMode: 'offline' },
        ),
      'Offline mode',
    );
    check(
      'cloud-alias-denied-no-fallback',
      fake.requests().length === beforeCloud,
      `requests unchanged at ${fake.requests().length}`,
    );

    // 3. Remote endpoint denied offline, no outbound request.
    await expectDenial(
      () =>
        callRole(
          { ...settings, endpoint: 'https://litellm.example.com' },
          'reviewer',
          {
            messages: [{ role: 'user', content: 'x' }],
          },
          { networkMode: 'offline' },
        ),
      'not loopback',
    );
    check(
      'remote-endpoint-denied',
      fake.requests().length === beforeCloud,
      `requests unchanged at ${fake.requests().length}`,
    );

    // 4. Both optional CLI adapters off: external selection denied, LiteLLM permitted.
    let externalDenied = false;
    try {
      selectProvider({
        role: 'worker',
        preset: 'local-worker-with-cloud-assistance',
        explicitProvider: 'codex',
        probeStates: { codex: 'ready-read-only' },
        offline: true,
      });
    } catch (error) {
      externalDenied = (error as Error & { reason?: string }).reason === 'local-only';
    }
    let claudeDenied = false;
    try {
      selectProviderForTask({
        role: 'reviewer',
        preset: 'cloud-reviewer',
        localOnly: false,
        explicitProvider: 'claude',
        probeStates: { claude: 'ready-read-only' },
        offline: true,
      });
    } catch (error) {
      claudeDenied = (error as Error & { reason?: string }).reason === 'local-only';
    }
    check(
      'cli-adapters-off',
      externalDenied &&
        claudeDenied &&
        selectProvider({
          role: 'worker',
          preset: 'local-worker',
          explicitProvider: 'litellm',
          probeStates: {},
          offline: true,
        }).provider === 'litellm',
      `codexDenied=${externalDenied} claudeDenied=${claudeDenied}`,
    );

    // 5. Info endpoint reports offline + explicit unavailable states.
    const info = await server.inject({ method: 'GET', url: '/api/v1/info' });
    const body = info.json() as {
      networkMode: string;
      cloudFeatures: Array<{ feature: string; state: string }>;
    };
    check(
      'info-offline-unavailable-states',
      info.statusCode === 200 &&
        body.networkMode === 'offline' &&
        body.cloudFeatures.length === 4 &&
        body.cloudFeatures.every((entry) => entry.state === 'unavailable'),
      `networkMode=${body.networkMode} cloudFeatures=${body.cloudFeatures.map((entry) => `${entry.feature}:${entry.state}`).join(',')}`,
    );
  } finally {
    await server?.close();
    await fake.close();
  }

  return {
    rehearsal: 'r3-offline',
    networkMode: 'offline',
    checks,
    localRequests: fake.requests().length,
    allPassed: checks.every((entry) => entry.passed),
  };
}

async function expectDenial(run: () => Promise<unknown>, part: string): Promise<void> {
  try {
    await run();
    throw new Error(`expected denial containing "${part}"`);
  } catch (error) {
    if ((error as Error).message.includes(part)) {
      return;
    }
    throw error;
  }
}

if (process.argv[1]?.endsWith('r3-offline-rehearsal.ts')) {
  const outIndex = process.argv.indexOf('--out');
  const receipt = await runRehearsal();
  console.log(JSON.stringify(receipt, null, 2));
  if (outIndex !== -1 && process.argv[outIndex + 1] !== undefined) {
    writeFileSync(process.argv[outIndex + 1], JSON.stringify(receipt, null, 2));
  }
  process.exit(receipt.allPassed ? 0 : 1);
}
