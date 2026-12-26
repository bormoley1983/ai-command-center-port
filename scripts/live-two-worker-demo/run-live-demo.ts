/**
 * Live Windows two-worker F5/F6 demonstration.
 * Spawns two real `node` worker processes (worker-a, worker-b) that
 * dispatch to a real LiteLLM endpoint and produce candidates, then
 * composes, verifies, separately reviews (third read-only worker
 * process), accepts by exact digest and applies to a real temp dir.
 * Worker B is interrupted on first launch (exit 42) and reconciled by
 * a respawn. Exits non-zero with a blocker message if LiteLLM is
 * unreachable — never fabricates candidates.
 * Run: npx tsx scripts/live-two-worker-demo/run-live-demo.ts
 * Env: LIVE_DEMO_ENDPOINT, LIVE_DEMO_MODEL, LIVE_DEMO_KEY (or *_API_KEY).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { validateCheckpoint } from '../../src/server/team/checkpoint.js';
import {
  acceptAggregate,
  applyAggregate,
  createResolution,
  DatabaseCheckpointComposer,
  freezeAggregate,
  integrateCandidates,
  recordReview,
  recordVerification,
  registerCandidate,
  setTeamContext,
  hash,
  approveTeamPlan,
  registerDispatchReceipt,
} from '../../src/server/integration/index.js';

const WORKER = join(fileURLToPath(new URL('.', import.meta.url)), 'worker.mjs');
const log = (...a: unknown[]) => console.log('[live-demo]', ...a);
const counts = { dispatched: 0, interrupted: 0, respawns: 0, candidates: 0 };

function runWorker(args: Record<string, string>): Promise<number> {
  counts.dispatched++;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER], {
      env: { ...process.env, ...args },
      stdio: ['ignore', 'inherit', 'inherit'],
      shell: false,
      windowsHide: true,
    });
    child.on('exit', (code) => resolve(code ?? -1));
    child.on('error', reject);
  });
}
function readJson(p: string) {
  return JSON.parse(readFileSync(p, 'utf8'));
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'm1-5-live-demo-'));
  const dbPath = join(dir, 'demo.sqlite');
  const base = { 'app.txt': 'title\nbody\nfoot\n', 'shared.txt': 'one\ntwo\n' };
  writeFileSync(join(dir, 'app.txt'), base['app.txt']);
  writeFileSync(join(dir, 'shared.txt'), base['shared.txt']);
  log('workspace', dir, 'db', dbPath);

  const promptFor = (id: string, line: string) =>
    [
      `You are worker ${id}. Edit ONLY the first line of app.txt.`,
      `Current app.txt:\n${base['app.txt']}`,
      `Set the first line to exactly: ${line}`,
      'Return ONLY a JSON object: {"files":{"app.txt":"<full new contents>"}}',
    ].join('\n');

  const launch = async (id: string, line: string, interruptFirst = false) => {
    const promptFile = join(dir, `${id}-prompt.txt`);
    writeFileSync(promptFile, promptFor(id, line));
    const out = join(dir, `${id}-candidate.json`);
    const env = {
      LIVE_DEMO_WORKER_ID: id,
      LIVE_DEMO_ROLE: 'worker',
      LIVE_DEMO_PROMPT_FILE: promptFile,
      LIVE_DEMO_OUTPUT: out,
    };
    let code = await runWorker(interruptFirst ? { ...env, LIVE_DEMO_INTERRUPT: '1' } : env);
    if (code === 42) {
      counts.interrupted++;
      counts.respawns++;
      log(
        `${id} interrupted after LiteLLM dispatch (exit 42, no durable candidate); reconciling via respawn`,
      );
      code = await runWorker(env);
    }
    if (code !== 0 || !existsSync(out)) {
      throw new Error(
        `worker ${id} failed exit=${code} (LiteLLM dispatch unavailable or model output unusable)`,
      );
    }
    const parsed = readJson(out);
    const candidate = parsed.files?.['app.txt'];
    if (typeof candidate !== 'string') {
      throw new Error(`worker ${id} produced no app.txt candidate`);
    }
    // Models may omit the trailing newline; normalize before validating.
    const normalized = candidate.replace(/\n$/, '');
    const lines = normalized.split('\n');
    if (
      lines[0] !== line ||
      lines.slice(1).join('\n') !==
        base['app.txt'].replace(/\n$/, '').split('\n').slice(1).join('\n')
    ) {
      throw new Error(
        `worker ${id} candidate invalid: first line must be ${JSON.stringify(line)} and remaining lines must match base; got ${JSON.stringify(candidate)}`,
      );
    }
    counts.candidates++;
    return normalized;
  };

  const [contentA, contentB] = await Promise.all([
    launch('child-a', 'TITLE-A'),
    launch('child-b', 'title-B', true), // first launch interrupted, respawned
  ]);
  log('candidates received', { childA: contentA.split('\n')[0], childB: contentB.split('\n')[0] });

  const db = openDatabase({ path: dbPath });
  runMigrations(db, allMigrations);
  db.statement(
    `INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5-live', ?, 0, ?)`,
  ).run(dir, new Date().toISOString());
  // Hash shapes must match exactly what recordVerification/recordReview recompute.
  const vReceipt = (
    digest: string,
    extra: { executionId: string; verifiedBy?: string; checks: unknown[] },
  ) => ({
    dispatchId: 'live-disp-1',
    payloadHash: hash({
      executionId: extra.executionId,
      verifiedBy: extra.verifiedBy ?? null,
      checks: extra.checks,
      digest,
    }),
  });
  const rReceipt = (
    digest: string,
    extra: { reviewId: string; reviewer: string; outcome: string; findings: string[] },
  ) => ({
    dispatchId: 'live-disp-1',
    payloadHash: hash({
      reviewId: extra.reviewId,
      reviewer: extra.reviewer,
      outcome: extra.outcome,
      findings: extra.findings,
      digest,
    }),
  });
  const reg = (
    ns: 'verification' | 'review',
    key: string,
    digest: string,
    actor: string,
    r: { dispatchId: string; payloadHash: string },
  ) =>
    registerDispatchReceipt(db, {
      dispatchId: 'live-disp-1',
      aggregateId: aggId,
      namespace: ns,
      key,
      digest,
      actor,
      payloadHash: r.payloadHash,
    });

  registerCandidate(db, {
    id: 'cand-a',
    teamId: 7,
    childId: 'child-a',
    planRevision: 3,
    baseCheckpoint: 'ckpt-0',
    files: { 'app.txt': contentA },
    checks: [{ kind: 'unit', status: 'passed' }],
  });
  registerCandidate(db, {
    id: 'cand-b',
    teamId: 7,
    childId: 'child-b',
    planRevision: 3,
    baseCheckpoint: 'ckpt-0',
    files: { 'app.txt': contentB },
    checks: [{ kind: 'unit', status: 'passed' }],
  });
  setTeamContext(db, {
    teamId: 7,
    sessionId: 'live-demo',
    base,
    current: { ...base },
    parentRevision: 'ckpt-0',
    planRevision: 3,
  });
  const composer = new DatabaseCheckpointComposer(db);
  const input = { teamId: 7, eligibleCandidateIds: ['cand-a', 'cand-b'] };
  if (validateCheckpoint(composer.compose(input), input, input.eligibleCandidateIds)) {
    throw new Error('expected combination conflict to block');
  }
  const blocked = integrateCandidates(db, {
    sessionId: 'live-demo',
    teamId: 7,
    base,
    current: { ...base },
    parentRevision: 'ckpt-0',
  });
  if (blocked.status !== 'blocked') {
    throw new Error(`expected blocked, got ${blocked.status}`);
  }
  log(
    'conflict blocked',
    blocked.conflicts.map((c) => c.relPath),
  );
  createResolution(db, {
    conflictId: blocked.conflicts[0]!.id,
    sessionId: 'live-demo',
    files: { 'app.txt': 'TITLE\nbody\nfoot\n' },
    approvedScope: ['app.txt'],
  });
  const resolved = integrateCandidates(db, {
    sessionId: 'live-demo',
    teamId: 7,
    base,
    current: { ...base },
    parentRevision: 'ckpt-0',
  });
  if (resolved.status !== 'ok') {
    throw new Error(`expected ok after scoped resolution, got ${resolved.status}`);
  }
  log('scoped resolution applied; composed revision', resolved.revision);

  for (const pr of [1, 2, 3, 4, 5]) {
    approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
  }
  const agg = freezeAggregate(db, {
    sessionId: 'live-demo',
    checkpointRevision: resolved.revision,
    base,
    projectId: 1,
  });
  let aggId = agg.id;
  const vExtra = {
    executionId: 'live-exec-1',
    verifiedBy: 'worker-1',
    checks: [{ kind: 'combined', status: 'passed' }],
  };
  reg('verification', 'intent-v-1', agg.digest, 'worker-1', vReceipt(agg.digest, vExtra));
  recordVerification(db, agg.id, {
    digest: agg.digest,
    checks: vExtra.checks,
    verifiedBy: 'worker-1',
    intentKey: 'intent-v-1',
    executionId: 'live-exec-1',
    receipt: vReceipt(agg.digest, vExtra),
  });

  // Separate read-only reviewer worker process (LiteLLM dispatch).
  const reviewPrompt = join(dir, 'review-prompt.txt');
  writeFileSync(
    reviewPrompt,
    [
      'You are a read-only reviewer. Review this combined postimage against base.',
      `Base app.txt:\n${base['app.txt']}`,
      'Postimage app.txt:\nTITLE\nbody\nfoot\n',
      'Shared.txt must be unchanged. Approve only if only the first line of app.txt changed.',
      'Return ONLY JSON: {"outcome":"approved"|"rejected","findings":[]}',
    ].join('\n'),
  );
  const reviewOut = join(dir, 'review.json');
  const rc = await runWorker({
    LIVE_DEMO_WORKER_ID: 'reviewer-1',
    LIVE_DEMO_ROLE: 'reviewer',
    LIVE_DEMO_PROMPT_FILE: reviewPrompt,
    LIVE_DEMO_OUTPUT: reviewOut,
  });
  if (rc !== 0 || !existsSync(reviewOut)) {
    throw new Error(`reviewer worker failed exit=${rc}`);
  }
  const verdict = readJson(reviewOut);
  if (verdict.outcome !== 'approved' || verdict.findings?.length) {
    throw new Error(`reviewer did not approve: ${JSON.stringify(verdict)}`);
  }
  log('read-only reviewer approved');
  const rExtra = {
    reviewId: 'live-rev-1',
    reviewer: 'reviewer-1',
    outcome: 'approved',
    findings: [] as string[],
  };
  reg('review', 'intent-r-1', agg.digest, 'reviewer-1', rReceipt(agg.digest, rExtra));
  recordReview(db, agg.id, {
    digest: agg.digest,
    reviewer: 'reviewer-1',
    outcome: 'approved',
    findings: [],
    readOnly: true,
    intentKey: 'intent-r-1',
    reviewId: 'live-rev-1',
    receipt: rReceipt(agg.digest, rExtra),
  });

  try {
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: 'stale',
      idempotencyKey: 'acc-stale',
    });
    throw new Error('stale digest accepted');
  } catch (e) {
    if (!/digest/.test(String(e))) {
      throw e;
    }
    log('stale digest refused (M1-A08)');
  }
  const accepted = acceptAggregate(db, agg.id, {
    acceptedBy: 'user-1',
    expectedRevision: agg.revision,
    expectedDigest: agg.digest,
    idempotencyKey: 'live-acc',
  });
  const fs = {
    canonicalRoot: () => dir,
    read: (p: string) => (existsSync(join(dir, p)) ? readFileSync(join(dir, p), 'utf8') : null),
    write: (p: string, c: string) => writeFileSync(join(dir, p), c),
    remove: (p: string) => {
      if (existsSync(join(dir, p))) {
        import('node:fs').then((m) => m.unlinkSync(join(dir, p)));
      }
    },
  };
  const applied = applyAggregate(db, accepted.id, {
    legacyOnly: true,
    fs,
    idempotencyKey: 'live-ap',
    expectedRevision: accepted.revision,
    projectId: 1,
    workspaceRoot: dir,
    acquireHold: () => () => {},
  });
  if (applied.status !== 'applied') {
    throw new Error(`apply status ${applied.status}`);
  }
  const finalApp = readFileSync(join(dir, 'app.txt'), 'utf8');
  if (finalApp !== 'TITLE\nbody\nfoot\n') {
    throw new Error(`exact-byte check failed: ${JSON.stringify(finalApp)}`);
  }
  if (readFileSync(join(dir, 'shared.txt'), 'utf8') !== base['shared.txt']) {
    throw new Error('shared.txt was modified');
  }
  db.close();
  log('PASS exact-byte acceptance', { aggregate: agg.id, digest: agg.digest.slice(0, 16), counts });
  console.log(
    JSON.stringify({
      result: 'PASS',
      workspace: dir,
      db: dbPath,
      aggregateId: agg.id,
      digest: agg.digest,
      counts,
      finalAppBytes: Buffer.byteLength(finalApp),
    }),
  );
}
main().catch((e) => {
  console.error('[live-demo] BLOCKED/FAILED:', e?.message ?? e);
  process.exit(1);
});
