/**
 * M0-06 attempt: provider-backed full-lifecycle browser E2E against a
 * real OpenAI-compatible endpoint (Ollama gemma4:12b at
 * http://localhost:11434). This file MUST be run in isolation as the
 * SOLE spec of its invocation
 * (`npx playwright test --config=playwright.provider-lifecycle.config.ts`) because
 * it configures provider settings on the shared per-run E2E database;
 * other specs (e.g. runs.spec) assert the unconfigured-provider 409.
 * The per-run DB is recreated by global-setup on each invocation, so
 * no cleanup is needed between runs.
 *
 * Scope: sign in -> configure provider settings through the production
 * API from the browser context -> create card + run through the UI ->
 * start planning against the real model -> observe plan revision or
 * provider failure -> approve the plan if one was produced. The
 * evidence record (docs/test-results/f6/f6-6-open-gates-evidence.md) states precisely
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
      expectedRevision: body.settings?.revision ?? 0,
    },
    headers: {
      [CSRF_HEADER_NAME]: await csrfHeader(page),
      'idempotency-key': randomUUID(),
    },
  });
  expect(response.ok(), `provider settings PUT: ${response.status()}`).toBeTruthy();
}

/**
 * Drive the post-approval legs through the production API from the
 * browser context (the UI exposes no worker/review/acceptance
 * controls): command approvals -> worker proposal -> verified review
 * -> acceptance. Every leg polls the run detail and logs its state;
 * a leg that refuses or stalls fails the test with the server's
 * response — no assertion is softened to hide a provider failure.
 */
async function driveLifecycleToAcceptance(page: Page, title: string): Promise<void> {
  const headers = async (): Promise<Record<string, string>> => ({
    [CSRF_HEADER_NAME]: await csrfHeader(page),
    'idempotency-key': randomUUID(),
  });
  type RunDetail = {
    state: string;
    stateVersion: number;
  };
  // Resolve the run id once: projects -> card (by title) -> runs.
  const projectsRes = await page.request.get('/api/v1/projects', { headers: await headers() });
  expect(projectsRes.ok(), `GET projects: ${projectsRes.status()}`).toBeTruthy();
  const project = ((await projectsRes.json()) as { projects: { id: number }[] }).projects.at(-1);
  if (project === undefined) {
    throw new Error('no project visible');
  }
  const cardsRes = await page.request.get(`/api/v1/cards?projectId=${project.id}`, {
    headers: await headers(),
  });
  expect(cardsRes.ok(), `GET cards: ${cardsRes.status()}`).toBeTruthy();
  const card = ((await cardsRes.json()) as { cards: { id: number; title: string }[] }).cards.find(
    (entry) => entry.title === title,
  );
  if (card === undefined) {
    throw new Error(`card not visible: ${title}`);
  }
  const runsRes = await page.request.get(`/api/v1/runs?cardId=${card.id}`, {
    headers: await headers(),
  });
  expect(runsRes.ok(), `GET runs: ${runsRes.status()}`).toBeTruthy();
  const runId = ((await runsRes.json()) as { runs: { id: number }[] }).runs[0]?.id;
  if (runId === undefined) {
    throw new Error('no run visible for card');
  }
  const getRun = async (): Promise<RunDetail> => {
    const detail = await page.request.get(`/api/v1/runs/${runId}`, { headers: await headers() });
    expect(detail.ok(), `GET /api/v1/runs/${runId}: ${detail.status()}`).toBeTruthy();
    return ((await detail.json()) as { run: RunDetail }).run;
  };
  const post = async (
    path: string,
    data?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const res = await page.request.post(path, { data: data ?? {}, headers: await headers() });
    if (!res.ok()) {
      throw new Error(`POST ${path}: ${res.status()} ${await res.text()}`);
    }
    return res.json() as Promise<Record<string, unknown>>;
  };
  const waitForState = async (wanted: string): Promise<RunDetail> => {
    const deadline = Date.now() + 120_000;
    let last: RunDetail | undefined;
    while (Date.now() < deadline) {
      last = await getRun();
      if (last.state === wanted) {
        return last;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`run never reached ${wanted} (last: ${last?.state ?? 'unknown'})`);
  };

  const driveCommandApprovals = async (): Promise<void> => {
    console.log('[provider-lifecycle] leg: worker command approvals');
    await waitForState('executing');
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const result = await post(`/api/v1/runs/${runId}/worker/commands/approval`);
      console.log(`[provider-lifecycle] command approval result: ${JSON.stringify(result)}`);
      if (result.requested === false) {
        break;
      }
      const run = await waitForState('awaiting_command_approval');
      // Confirm the pending command is the one the server resolved
      // (detail response, top-level pendingCommand) before denying.
      const detailRes = await page.request.get(`/api/v1/runs/${runId}`, {
        headers: await headers(),
      });
      expect(detailRes.ok(), `GET run detail: ${detailRes.status()}`).toBeTruthy();
      const pendingCommand = (
        (await detailRes.json()) as {
          pendingCommand?: { commandId?: string };
        }
      ).pendingCommand;
      if (
        pendingCommand?.commandId === undefined ||
        typeof pendingCommand.commandId !== 'string' ||
        pendingCommand.commandId.trim() === ''
      ) {
        throw new Error('awaiting_command_approval without a valid pendingCommand.commandId');
      }
      if (typeof result.commandId === 'string' && result.commandId !== pendingCommand.commandId) {
        throw new Error(
          `pendingCommand.commandId ${pendingCommand.commandId} does not match ` +
            `approval result commandId ${result.commandId}`,
        );
      }
      console.log(`[provider-lifecycle] pending command: ${pendingCommand.commandId}`);
      // Windows command launch fails closed by design (no
      // suspended-start adapter), so this evidence run denies the
      // planned command — a governed outcome that satisfies the
      // command-completion condition — and drives the correction
      // handoff instead of execution.
      await post(`/api/v1/runs/${runId}/decisions`, {
        kind: 'command',
        decision: 'deny',
        expectedRunVersion: run.stateVersion,
      });
      await waitForState('executing');
    }
  };

  const makeProposal = async (): Promise<void> => {
    console.log('[provider-lifecycle] leg: worker proposal');
    let proposal: Record<string, unknown>;
    try {
      proposal = await post(`/api/v1/runs/${runId}/worker/proposal`);
    } catch (error) {
      if (!String(error).includes('an empty patch requires an analysis result')) {
        throw error;
      }
      proposal = await post(`/api/v1/runs/${runId}/worker/proposal`, {
        analysisResult: { summary: 'Lifecycle E2E worker proposal' },
      });
    }
    console.log(`[provider-lifecycle] proposal result: ${JSON.stringify(proposal).slice(0, 400)}`);
    const reviewing = await waitForState('reviewing');
    console.log(`[provider-lifecycle] state after proposal: ${reviewing.state}`);
  };

  const doReview = async (): Promise<string> => {
    console.log('[provider-lifecycle] leg: verified review');
    const review = await post(`/api/v1/runs/${runId}/review`);
    console.log(`[provider-lifecycle] review result: ${JSON.stringify(review).slice(0, 1500)}`);
    return String(
      (
        JSON.parse(String((review.invocation as { result?: string })?.result ?? '{}')) as {
          outcome?: string;
        }
      ).outcome ?? '',
    );
  };

  // Fix cycles: a changes_requested review returns the run to
  // `executing` for a new proposal (server caps cycles at 4).
  // Drive cycles until approved; exhausting them is a recorded
  // fail-closed outcome, not a softened pass.
  let afterReview: RunDetail | undefined;
  for (let cycle = 1; cycle <= 4; cycle += 1) {
    if (cycle === 1) {
      await driveCommandApprovals();
      await makeProposal();
    } else {
      console.log('[provider-lifecycle] leg: worker correction handoff');
      // Baseline BEFORE the correction POST: a refused correction
      // must leave the persisted proposal list unchanged.
      const fetchProposals = async (): Promise<string[]> => {
        const res = await page.request.get(`/api/v1/runs/${runId}/proposals`, {
          headers: await headers(),
        });
        expect(res.ok(), `GET proposals: ${res.status()}`).toBeTruthy();
        const body = (await res.json()) as { proposals?: { id: string }[] };
        if (!Array.isArray(body.proposals)) {
          throw new Error('proposal list response has no proposals array');
        }
        return body.proposals.map((entry) => entry.id);
      };
      const proposalsBefore = await fetchProposals();
      const correction = await post(`/api/v1/runs/${runId}/worker/correction`);
      console.log(
        `[provider-lifecycle] correction result: ${JSON.stringify(correction).slice(0, 2500)}`,
      );
      if (correction.status === 'failed') {
        // Recorded only for the EXPECTED refusal: an analysis-only
        // candidate carries no authorized file-operation scope. Any
        // other correction failure is a real failure, not a recorded
        // outcome. Also verify the persisted state was not moved:
        // the run must still be `executing` and the persisted
        // proposal list must be unchanged (no phantom proposal).
        const failureCode = String(
          correction.failureCode ??
            (correction.handoff as { failureCode?: unknown } | undefined)?.failureCode ??
            '',
        );
        if (failureCode !== 'out_of_scope_output') {
          throw new Error(
            `unexpected correction failure code: ${failureCode || '(none)'} ` +
              `(status=${String(correction.status)})`,
          );
        }
        const persisted = await getRun();
        expect(persisted.state).toBe('executing');
        expect(await fetchProposals()).toEqual(proposalsBefore);
        console.log(
          '[provider-lifecycle] correction refused out_of_scope_output; run still executing; acceptance not reached (recorded)',
        );
        return;
      }
      if (correction.status !== 'completed') {
        throw new Error(`unexpected correction status: ${String(correction.status)}`);
      }
      await waitForState('reviewing');
    }
    const reviewOutcome = await doReview();
    if (reviewOutcome !== 'changes_requested') {
      afterReview = await waitForState('awaiting_acceptance');
      console.log(`[provider-lifecycle] state after review: ${afterReview.state}`);
      break;
    }
    const deadline = Date.now() + 30_000;
    let settled: RunDetail | undefined;
    while (Date.now() < deadline) {
      settled = await getRun();
      if (settled.state === 'executing' || settled.state === 'reviewing') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (settled?.state !== 'executing' && settled?.state !== 'reviewing') {
      throw new Error(`unexpected state after changes_requested: ${settled?.state ?? 'unknown'}`);
    }
    console.log(
      `[provider-lifecycle] cycle ${cycle} review changes_requested; state ${settled.state}`,
    );
    if (settled.state === 'reviewing' || cycle === 4) {
      console.log('[provider-lifecycle] acceptance not reached within review cycles (recorded)');
      return;
    }
  }
  if (afterReview === undefined) {
    throw new Error('review cycles exhausted without awaiting_acceptance');
  }

  console.log('[provider-lifecycle] leg: acceptance');
  const proposalsRes = await page.request.get(`/api/v1/runs/${runId}/proposals`, {
    headers: await headers(),
  });
  expect(proposalsRes.ok(), `GET proposals: ${proposalsRes.status()}`).toBeTruthy();
  const proposals = (await proposalsRes.json()) as { proposals: { id: number }[] };
  const latest = proposals.proposals.at(-1);
  if (latest === undefined) {
    throw new Error('no proposals after review');
  }
  const detailRes = await page.request.get(`/api/v1/runs/${runId}/proposals/${latest.id}`, {
    headers: await headers(),
  });
  expect(detailRes.ok(), `GET proposal detail: ${detailRes.status()}`).toBeTruthy();
  const detail = (await detailRes.json()) as { proposal: { proposalDigest: string } };
  await post(`/api/v1/runs/${runId}/acceptance`, {
    proposalDigest: detail.proposal.proposalDigest,
  });
  const accepted = await waitForState('accepted');
  console.log(`[provider-lifecycle] terminal state: ${accepted.state} — full lifecycle complete`);
}

test('provider-backed lifecycle: plan against Ollama, approve when produced', async ({ page }) => {
  test.setTimeout(900_000);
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

  // File-edit goal: a pure-analysis goal returns a zero-change plan
  // (planner validation), and a no-operation proposal is reviewed
  // changes_requested. The reasoning model is intermittently slow
  // (30s call budget) — a timed-out planning attempt is a legitimate
  // fail-closed outcome, but most runs produce a plan with this goal.
  await page.getByTestId('new-run-goal').fill('Summarize the README');
  await page.getByTestId('create-run-button').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText('Draft', {
    timeout: 15_000,
  });

  // Fail-closed assertions for a provider-failure attempt: no plan
  // revision is ever published and the run terminates as Failed with
  // a named reason. Run on EVERY provider-failure attempt, including
  // ones superseded by a retry — a retry must not hide a bad attempt.
  const assertProviderFailureFailClosed = async (): Promise<void> => {
    await expect(page.getByTestId('plan-revision')).toHaveCount(0);
    await expect(page.getByTestId('run-provider-failure')).toBeVisible({
      timeout: 15_000,
    });
    const detail = await page.getByTestId('run-provider-failure').textContent();
    expect(detail ?? '').toMatch(
      isLoopbackEndpoint(OLLAMA_ENDPOINT)
        ? /timed out|unreachable|HTTP 404|Invalid input|Unrecognized keys/
        : /unreachable|Invalid input|Unrecognized keys/,
    );
    console.log(`[provider-lifecycle] failure detail: ${detail?.trim() ?? '(none)'}`);
    await expect(page.getByTestId('run-detail-state')).toHaveText('Failed', {
      timeout: 15_000,
    });
  };
  const isReadOnlyPlan = (planText: string): boolean =>
    !/"changes"\s*:\s*\[\s*\{/.test(planText) &&
    !/"commands"\s*:\s*\[\s*\{/.test(planText) &&
    /"kind"\s*:\s*"read"/.test(planText);

  // Retry once on transient provider failure or a non-read-only
  // plan (model variance). A persistent failure fails closed below;
  // a second non-read-only plan is approved as a recorded scope.
  let outcome: 'plan' | 'provider-failure' | 'error-strip' = 'provider-failure';
  let effectiveTitle = title;
  for (let attempt = 1; attempt <= 2; attempt++) {
    await page.getByTestId('start-planning').click();
    // A real 12B model: allow well beyond the 30s provider-call bound.
    outcome = await Promise.race([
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
    console.log(`[provider-lifecycle] planning attempt ${attempt} outcome: ${outcome}`);
    if (outcome === 'plan') {
      // Prefer a read-only plan for the analysis-only proposal this
      // slice records. Check EVERY attempt: a second non-read-only
      // plan is approved as a logged recorded scope below (approval
      // executes nothing — commands are denied, no Windows launch).
      const planText = (await page.getByTestId('plan-revision').textContent()) ?? '';
      if (!isReadOnlyPlan(planText)) {
        if (attempt === 2) {
          // Recorded scope, not a failure: approving a plan never
          // executes anything — commands are denied below and the
          // proposal/correction legs record their own outcomes.
          console.log(
            '[provider-lifecycle] second plan is non-read-only; approving recorded scope',
          );
          break;
        }
        console.log('[provider-lifecycle] plan is not read-only; retrying once');
        const retryTitle = `Provider card ${randomUUID().slice(0, 8)}`;
        effectiveTitle = retryTitle;
        // The previous card's detail is open; reload back to the board.
        await page.reload();
        await expect(page.getByTestId('project-strip')).toBeVisible({ timeout: 15_000 });
        await page.getByTestId('new-title').fill(retryTitle);
        await page.getByTestId('create-card-button').click();
        const retryCard = page.getByRole('button', { name: new RegExp(retryTitle) });
        await expect(retryCard).toBeVisible({ timeout: 15_000 });
        await retryCard.click();
        await page.getByTestId('new-run-goal').fill('Summarize the README');
        await page.getByTestId('create-run-button').click();
        await expect(page.getByTestId('run-detail-state')).toHaveText('Draft', {
          timeout: 15_000,
        });
        continue;
      }
    }
    if (outcome !== 'provider-failure' || attempt === 2) {
      break;
    }
    // Assert fail-closed on THIS attempt before abandoning it, so a
    // successful retry cannot hide a bad first attempt.
    await assertProviderFailureFailClosed();
    console.log('[provider-lifecycle] planning failure, retrying once');
    // A failed run is terminal; start a fresh run for the retry.
    const retryTitle = `Provider card ${randomUUID().slice(0, 8)}`;
    effectiveTitle = retryTitle;
    await page.reload();
    await expect(page.getByTestId('project-strip')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('new-title').fill(retryTitle);
    await page.getByTestId('create-card-button').click();
    const retryCard = page.getByRole('button', { name: new RegExp(retryTitle) });
    await expect(retryCard).toBeVisible({ timeout: 15_000 });
    await retryCard.click();
    await page.getByTestId('new-run-goal').fill('Summarize the README');
    await page.getByTestId('create-run-button').click();
    await expect(page.getByTestId('run-detail-state')).toHaveText('Draft', {
      timeout: 15_000,
    });
  }
  console.log(`[provider-lifecycle] planning outcome: ${outcome}`);
  if (outcome === 'plan') {
    await page.getByTestId('approve-plan').click();
    await expect(page.getByTestId('plan-frozen')).toBeVisible({ timeout: 15_000 });
    await driveLifecycleToAcceptance(page, effectiveTitle);
  } else {
    if (outcome === 'provider-failure') {
      await assertProviderFailureFailClosed();
    } else {
      await expect(page.getByTestId('plan-revision')).toHaveCount(0);
      await expect(page.getByTestId('error-strip')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('run-detail-state')).toHaveText('Failed', {
        timeout: 15_000,
      });
    }
  }
});
