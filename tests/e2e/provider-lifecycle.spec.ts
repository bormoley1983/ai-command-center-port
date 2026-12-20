/**
 * M0-06 attempt: provider-backed full-lifecycle browser E2E against a
 * real OpenAI-compatible endpoint (Ollama gemma4:12b at
 * http://localhost:11434). This file MUST be run in isolation as the
 * SOLE spec of its invocation
 * (`npx playwright test tests/e2e/provider-lifecycle.spec.ts`) because
 * it configures provider settings on the shared per-run E2E database;
 * other specs (e.g. runs.spec) assert the unconfigured-provider 409.
 * The per-run DB is recreated by global-setup on each invocation, so
 * no cleanup is needed between runs.
 *
 * Scope: sign in -> configure provider settings through the production
 * API from the browser context -> create card + run through the UI ->
 * start planning against the real model -> observe plan revision or
 * provider failure -> approve the plan if one was produced. The
 * evidence record (docs/f6-6-open-gates-evidence.md) states precisely
 * how far the lifecycle got; a fail-closed provider failure is a
 * legitimate, recorded outcome, not a skipped test.
 */
import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { ensureProjectWithPrefix, signIn } from './helpers.js';
import { createNonGitProject, createSandbox, type Sandbox } from '../fixtures/harness.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { CSRF_HEADER_NAME } from '../../src/server/auth/csrf.js';

test.describe.configure({ mode: 'serial' });

// CI must skip this spec: it configures provider settings on the shared
// per-run E2E database, which would break runs.spec's unconfigured-409
// assertion. Local evidence runs opt in with the EXACT value 1 under
// playwright.provider-lifecycle.config.ts, which matches only this
// file and generates its own per-run E2E database directory
// (tests/e2e/paths.ts). The main config testIgnores this file.
test.skip(
  process.env.ACC_E2E_PROVIDER_LIFECYCLE !== '1',
  'set ACC_E2E_PROVIDER_LIFECYCLE=1 and run this file as the sole spec',
);

const OLLAMA_ENDPOINT = process.env.ACC_E2E_PROVIDER_ENDPOINT ?? 'http://localhost:11434';
const OLLAMA_MODEL = process.env.ACC_E2E_PROVIDER_MODEL ?? 'gemma4:12b';
// Classification defaults from the endpoint host: only loopback
// endpoints inherit the 'local' fixture default. Any remote override
// defaults to 'unknown' and must never imply operatorConfirmedLocal.
// An explicit ACC_E2E_PROVIDER_CLASSIFICATION always wins.
// URL.hostname keeps brackets for IPv6 literals ([::1]); strip them
// before comparing. Loopback detection is endpoint-based, independent
// of any classification override.
function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}
function defaultClassificationFor(endpoint: string): 'local' | 'unknown' {
  return isLoopbackEndpoint(endpoint) ? 'local' : 'unknown';
}
const PROVIDER_CLASSIFICATION =
  process.env.ACC_E2E_PROVIDER_CLASSIFICATION ?? defaultClassificationFor(OLLAMA_ENDPOINT);

let sandbox: Sandbox;
let projectPath: string;

test.beforeEach(() => {
  sandbox = createSandbox('e2e-provider-');
  projectPath = createNonGitProject(sandbox, 1).path;
});

test.afterEach(() => {
  sandbox.cleanup();
});

async function csrfHeader(page: Page): Promise<string> {
  const cookies = await page.context().cookies();
  return cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.value ?? '';
}

async function configureProvider(page: Page): Promise<void> {
  const current = await page.request.get('/api/v1/provider/settings', {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  expect(current.ok()).toBeTruthy();
  const body = (await current.json()) as {
    settings: { revision: number } | null;
  };
  const response = await page.request.put('/api/v1/provider/settings', {
    data: {
      endpoint: OLLAMA_ENDPOINT,
      defaultModel: OLLAMA_MODEL,
      models: [
        {
          alias: OLLAMA_MODEL,
          classification: PROVIDER_CLASSIFICATION,
          operatorConfirmedLocal: PROVIDER_CLASSIFICATION === 'local',
        },
      ],
      roleOverrides: {
        coordinator: OLLAMA_MODEL,
        worker: OLLAMA_MODEL,
        reviewer: OLLAMA_MODEL,
      },
      reviewerAlternatives: [],
      // Private-LAN http exception: only for explicit non-loopback http
      // endpoints (e.g. the LAN LiteLLM). Loopback/https never set it.
      ...(OLLAMA_ENDPOINT.startsWith('http://') && !isLoopbackEndpoint(OLLAMA_ENDPOINT)
        ? { allowPrivateLanHttp: true }
        : {}),
      expectedRevision: body.settings?.revision ?? 0,
    },
    headers: {
      [CSRF_HEADER_NAME]: await csrfHeader(page),
      'idempotency-key': randomUUID(),
    },
  });
  expect(response.ok(), `provider settings PUT: ${response.status()}`).toBeTruthy();
}

test('provider-backed lifecycle: plan against Ollama, approve when produced', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await ensureProjectWithPrefix(page, 'e2e-provider-', projectPath);
  await expect(page.getByTestId('project-strip')).toBeVisible({ timeout: 15_000 });
  await configureProvider(page);

  const title = `Provider card ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(title);
  await page.getByTestId('create-card-button').click();
  const card = page.getByRole('button', { name: new RegExp(title) });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.getByTestId('card-detail')).toBeVisible({ timeout: 15_000 });

  await page.getByTestId('new-run-goal').fill('Add a greeting line to the README');
  await page.getByTestId('create-run-button').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText('Draft', {
    timeout: 15_000,
  });

  await page.getByTestId('start-planning').click();
  // A real 12B model: allow well beyond the 30s provider-call bound.
  const outcome = await Promise.race([
    page
      .getByTestId('plan-revision')
      .waitFor({ timeout: 180_000 })
      .then(() => 'plan' as const),
    page
      .getByTestId('run-provider-failure')
      .waitFor({ timeout: 180_000 })
      .then(() => 'provider-failure' as const),
    page
      .getByTestId('error-strip')
      .waitFor({ timeout: 180_000 })
      .then(() => 'error-strip' as const),
  ]);
  console.log(`[provider-lifecycle] planning outcome: ${outcome}`);
  if (outcome === 'plan') {
    await page.getByTestId('approve-plan').click();
    await expect(page.getByTestId('plan-frozen')).toBeVisible({ timeout: 15_000 });
  } else {
    // Fail-closed assertions (not just logs): no plan revision is ever
    // published on a failed planning attempt, and the run terminates as
    // Failed. For the timeout scenario the provider-failure banner is
    // the expected signal and must name the timeout.
    await expect(page.getByTestId('plan-revision')).toHaveCount(0);
    if (outcome === 'provider-failure') {
      await expect(page.getByTestId('run-provider-failure')).toBeVisible({
        timeout: 15_000,
      });
      const detail = await page.getByTestId('run-provider-failure').textContent();
      // Scenario-specific fail-closed reason: loopback providers fail
      // by call-budget timeout; remote endpoints fail as unreachable
      // (e.g. TLS failure against a plain-HTTP server). A run must
      // name the reason its scenario actually produces.
      expect(detail ?? '').toMatch(
        isLoopbackEndpoint(OLLAMA_ENDPOINT) ? /timed out/ : /unreachable/,
      );
      console.log(`[provider-lifecycle] failure detail: ${detail?.trim() ?? '(none)'}`);
    } else {
      await expect(page.getByTestId('error-strip')).toBeVisible({ timeout: 15_000 });
    }
    await expect(page.getByTestId('run-detail-state')).toHaveText('Failed', {
      timeout: 15_000,
    });
  }
});
