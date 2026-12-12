/**
 * F5-2 review round 3 — the three P2 regressions:
 * - P2-1: the legacy cap-transition fallback is bound to the CURRENT pause
 *   version + shape (an earlier pause's cap event never authorizes); a
 *   persisted marker lacking `pausedAtVersion` qualifies ONLY through the
 *   same current-pause evidence.
 * - P2-2: the bounded content reader refuses filesystem links (symlinks /
 *   reparse points) and non-regular files, with a race-free identity check.
 * - P2-3: the typed worker diff client matches the server contract
 *   (no side truncation markers; the proposal-level `entriesTruncated`
 *   marker is consumable).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  getRun,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { listProposals, transitionProposal } from '../../src/server/proposals/store.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import { applyCycleDecision, getCycleCapOptions } from '../../src/server/review/cycle-decisions.js';
import { appendEvent } from '../../src/server/board/events.js';
import { readBoundedContentBytes } from '../../src/server/workspace/content-store.js';
import { getFixCycleDiff, type FixCycleDiff } from '../../src/client/runs-api.js';

const DEPS = { actor: 'owner', now: (): Date => new Date('2026-12-12T12:00:00.000Z') };

function basePlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'edit', path: 'src/main.txt' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'implements the feature',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src'],
    commands: [],
  };
}

let app: AppDatabase;
let projectId: number;
let cardId: number;
let runId: number;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-12T00:00:00.000Z', 1)",
      )
      .run('/tmp/fixture').lastInsertRowid,
  );
  cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
});

afterEach(() => {
  app.close();
});

/** A run moved to `executing` with a frozen plan revision. */
function seedExecutingRun(): number {
  const id = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
  const revision = savePlanRevision(app, { runId: id, plan: basePlan() }, DEPS);
  freezePlanRevision(app, id, revision.revision, DEPS);
  let version = getRun(app, id)!.stateVersion;
  version = transitionRun(
    app,
    id,
    { to: 'planning', expectedStateVersion: version },
    DEPS,
  ).stateVersion;
  version = transitionRun(
    app,
    id,
    { to: 'awaiting_plan_approval', expectedStateVersion: version },
    DEPS,
  ).stateVersion;
  transitionRun(app, id, { to: 'executing', expectedStateVersion: version }, DEPS);
  return id;
}

/**
 * A genuine legacy cap pause: a real `reviewing -> paused` transition with
 * the cap resume surface + a recognized cap-exhaustion reason at the
 * CURRENT pause version (the durable legacy evidence — no marker event).
 * `reason` overrides the pause reason (for the round-4 P3 prefix test).
 */
function seedLegacyCapPause(
  reason = 'review-cycle budget exhausted (4) — paused (cycle-cap choices are F5-2)',
): { proposalDigest: string; pausedVersion: number } {
  const id = seedExecutingRun();
  runId = id;
  const proposal = submitRunProposal(app, id, { analysisResult: { summary: 'x' } }, DEPS).proposal;
  transitionProposal(app, proposal.id, { to: 'under_review' }, DEPS);
  app.statement('UPDATE proposals SET cycle_count = 4 WHERE id = ?').run(proposal.id);
  const reviewing = getRun(app, id)!;
  const paused = transitionRun(
    app,
    id,
    {
      to: 'paused',
      expectedStateVersion: reviewing.stateVersion,
      resumeState: 'awaiting_plan_approval',
      reason,
    },
    DEPS,
  );
  return { proposalDigest: proposal.proposalDigest, pausedVersion: paused.stateVersion };
}

describe('P2-1 — legacy cap evidence bound to the CURRENT pause', () => {
  it('a genuine legacy cap pause qualifies through its current-pause transition evidence', () => {
    const fixture = seedLegacyCapPause();
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(true);
    expect(options.consumed).toBe(4);
    expect(options.effectiveBudget).toBe(4);
    // The continuation applies (the charge + the resume).
    const outcome = applyCycleDecision(
      app,
      runId,
      {
        decision: 'continue',
        targetDigest: fixture.proposalDigest,
        expectedRunVersion: fixture.pausedVersion,
      },
      DEPS,
    );
    expect(outcome.run.state).toBe('executing');
  });

  it("an EARLIER pause's cap event never authorizes a LATER eligible pause (round-3 P2-1)", () => {
    // Pause #1: a genuine legacy cap pause (cap reason) at version V1 — it
    // qualifies on its own.
    const fixture = seedLegacyCapPause();
    expect(getCycleCapOptions(app, runId).available).toBe(true);
    // Resume, then pause AGAIN with a DIFFERENT reason at a NEW version V2.
    // The old cap event (V1) must NOT qualify the current pause (V2): the
    // legacy evidence is bound to the transition that produced the CURRENT
    // pause version.
    const resumed = transitionRun(
      app,
      runId,
      { to: 'awaiting_plan_approval', expectedStateVersion: fixture.pausedVersion },
      DEPS,
    );
    const toExec = transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: resumed.stateVersion },
      DEPS,
    );
    const paused2 = transitionRun(
      app,
      runId,
      {
        to: 'paused',
        expectedStateVersion: toExec.stateVersion,
        resumeState: 'awaiting_plan_approval',
        reason: 'explicit pause — awaiting operator input (not a cycle cap)',
      },
      DEPS,
    );
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(false);
    expect(options.reason).toContain('provenance');
    // A decision against the later pause is refused; nothing changes.
    expect(() =>
      applyCycleDecision(
        app,
        runId,
        {
          decision: 'continue',
          targetDigest: fixture.proposalDigest,
          expectedRunVersion: paused2.stateVersion,
        },
        DEPS,
      ),
    ).toThrow(/cycle-cap pause/);
    expect(getRun(app, runId)?.state).toBe('paused');
  });

  it('a persisted marker lacking pausedAtVersion qualifies ONLY via current-pause evidence', () => {
    // A persisted cap marker from a prior revision LACKS pausedAtVersion
    // (it cannot bind to the pause version). With the genuine current-pause
    // legacy evidence present, the pause qualifies THROUGH that evidence —
    // the unversioned marker is irrelevant (it never bound).
    seedLegacyCapPause();
    appendEvent(app, {
      type: 'review.cycle.cap_reached',
      actor: 'owner',
      runId,
      payload: {
        runId,
        proposalId: listProposals(app, { runId }).at(-1)!.id,
        consumed: 4,
        baseBudget: 4,
        effectiveBudget: 4,
        // No pausedAtVersion — a prior-revision marker.
      },
    });
    expect(getCycleCapOptions(app, runId).available).toBe(true);
    // Strip the legacy transition evidence: the SAME unversioned marker
    // WITHOUT current-pause evidence does NOT authorize.
    app
      .statement(
        "DELETE FROM events WHERE type = 'run.transitioned' AND json_extract(payload, '$.reason') LIKE 'review-cycle budget exhausted%'",
      )
      .run();
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(false);
    expect(options.reason).toBeDefined();
  });

  it('a reason that merely MENTIONS the cap phrase mid-sentence does not qualify (round-4 P3)', () => {
    // A genuine current-version legacy pause (right shape: reviewing ->
    // paused, cap resume surface, exhausted budget) but the reason only
    // MENTIONS the phrase mid-sentence — the legacy evidence is a PREFIX
    // match, so this does NOT qualify (round-4 P3: substring matching would
    // have accepted it).
    seedLegacyCapPause(
      'the operator noted in passing that review-cycle budget exhausted had been mentioned before',
    );
    const options = getCycleCapOptions(app, runId);
    expect(options.available).toBe(false);
    expect(options.reason).toBeDefined();
    // A decision against it is refused; nothing changes.
    const fixtureDigest = listProposals(app, { runId }).at(-1)!.proposalDigest;
    expect(() =>
      applyCycleDecision(
        app,
        runId,
        {
          decision: 'continue',
          targetDigest: fixtureDigest,
          expectedRunVersion: getRun(app, runId)!.stateVersion,
        },
        DEPS,
      ),
    ).toThrow(/cycle-cap pause/);
    expect(getRun(app, runId)?.state).toBe('paused');
  });
});

describe('P2-2 — the bounded reader refuses links + non-regular files', () => {
  let sandboxRoot: string;
  let privateDir: string;
  let storeDir: string;
  const DIGEST = createHash('sha256').update('hello world').digest('hex');

  beforeEach(() => {
    sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-round3-store-')));
    privateDir = join(sandboxRoot, 'private');
    storeDir = join(privateDir, 'proposal-content');
    mkdirSync(storeDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(sandboxRoot, { recursive: true, force: true });
  });

  it('a regular in-store object still succeeds', () => {
    writeFileSync(join(storeDir, DIGEST), 'hello world');
    const result = readBoundedContentBytes(app, DIGEST, 1024, { privateDataDir: privateDir });
    expect(result.bytes.toString('utf8')).toBe('hello world');
    expect(result.truncated).toBe(false);
  });

  it('refuses a benign matching-digest out-of-store alias (symlink/junction) when links are supported', () => {
    // The alias is named with the recorded digest and points OUT of the
    // store. The reader must refuse the link/reparse point (never serve
    // through it). Node reports Windows junctions as symbolic links, so a
    // junction (created without elevation) exercises the same branch.
    const outsideDir = join(sandboxRoot, 'outstore');
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(sandboxRoot, 'outside-target');
    writeFileSync(outsideFile, 'out-of-store content');
    const linkPath = join(storeDir, DIGEST);
    let linkCreated = false;
    for (const [type, target] of [
      ['file', outsideFile],
      ['junction', outsideDir],
    ] as const) {
      try {
        symlinkSync(target, linkPath, type);
        linkCreated = true;
        break;
      } catch {
        // Try the next link type (Windows: file symlinks need elevation /
        // developer mode, junctions do not).
      }
    }
    if (!linkCreated) {
      // PLATFORM LIMITATION: neither file symlinks nor junctions could be
      // created on this host. The containment check (lstat isSymbolicLink
      // refusal) is in place and is exercised on link-capable platforms
      // (e.g. Linux CI); the non-regular-file refusal is covered by the
      // directory test below.
      return;
    }
    try {
      expect(() =>
        readBoundedContentBytes(app, DIGEST, 1024, { privateDataDir: privateDir }),
      ).toThrow(/symbolic link|reparse/);
    } finally {
      rmSync(linkPath, { recursive: true, force: true });
    }
  });

  it('refuses a non-regular file (a directory at the digest path)', () => {
    mkdirSync(join(storeDir, DIGEST), { recursive: true });
    expect(() =>
      readBoundedContentBytes(app, DIGEST, 1024, { privateDataDir: privateDir }),
    ).toThrow(/not a regular file/);
  });

  it('refuses a STORE DIRECTORY (proposal-content) that is a junction/symlink escaping the root (round-4 P2)', () => {
    // The trusted private root + an EXTERNAL target directory holding a
    // regular, benign, MATCHING-digest object. The store directory
    // (proposal-content) is made a directory junction (Windows, no elevation)
    // / symlink (POSIX) pointing at the external target. The reader must
    // refuse the ESCAPED STORE DIRECTORY before the leaf is touched — even
    // though the external object has matching bytes (round-4 P2: the leaf
    // checks alone do not contain a linked store directory).
    const privateRoot = join(sandboxRoot, 'private-round4');
    mkdirSync(privateRoot, { recursive: true });
    const externalStore = join(sandboxRoot, 'external-store');
    mkdirSync(externalStore, { recursive: true });
    writeFileSync(join(externalStore, DIGEST), 'hello world');
    const storeLink = join(privateRoot, 'proposal-content');
    let linkCreated = false;
    for (const type of ['junction', 'dir'] as const) {
      try {
        symlinkSync(externalStore, storeLink, type);
        linkCreated = true;
        break;
      } catch {
        // Try the next link type (Windows: junction; POSIX: dir symlink).
      }
    }
    if (!linkCreated) {
      // PLATFORM LIMITATION: neither a directory junction nor a directory
      // symlink could be created. The ancestor-containment check is in place
      // and exercised on link-capable platforms; reported separately from
      // the file-symlink limit.
      return;
    }
    try {
      expect(() =>
        readBoundedContentBytes(app, DIGEST, 1024, { privateDataDir: privateRoot }),
      ).toThrow(/escapes the private data root|store directory/);
    } finally {
      rmSync(storeLink, { recursive: true, force: true });
    }
    // CONTROL: a regular object under an ORDINARY in-store directory still
    // succeeds (the containment refusal is specific to the escaped store).
    const normalRoot = join(sandboxRoot, 'private-normal');
    const normalStore = join(normalRoot, 'proposal-content');
    mkdirSync(normalStore, { recursive: true });
    writeFileSync(join(normalStore, DIGEST), 'hello world');
    const result = readBoundedContentBytes(app, DIGEST, 1024, { privateDataDir: normalRoot });
    expect(result.bytes.toString('utf8')).toBe('hello world');
  });
});

describe('P2-3 — the typed worker diff client matches the server contract', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('consumes entriesTruncated and an unavailable side through the published wrapper', async () => {
    // The server contract (routes/runs.ts): entries WITHOUT side truncation
    // markers, PLUS the proposal-level `entriesTruncated` marker.
    const serverDiff = {
      available: true,
      proposalId: 'prop-1',
      proposalDigest: 'digest-abc',
      reviewId: 7,
      entriesTruncated: true,
      entries: [
        {
          relPath: 'src/main.txt',
          ordinal: 0,
          baseAvailable: false, // an unavailable side (a create / damaged base)
          proposedAvailable: true,
          baseContent: null,
          proposedContent: 'new content',
          diff: null, // no diff without both sides
          diffTruncated: false,
        },
      ],
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(serverDiff), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const result: FixCycleDiff = await getFixCycleDiff(42);
    // The proposal-level truncation marker is consumable through the
    // published wrapper (it is part of the typed contract).
    expect(result.entriesTruncated).toBe(true);
    expect(result.available).toBe(true);
    expect(result.entries).toHaveLength(1);
    const entry = result.entries![0]!;
    // An unavailable side is representable + consumable; the side
    // truncation markers are GONE from the contract (the server omits them).
    expect(entry.baseAvailable).toBe(false);
    expect(entry.baseContent).toBeNull();
    expect(entry.proposedAvailable).toBe(true);
    expect(entry.diff).toBeNull();
    expect('baseTruncated' in entry).toBe(false);
    expect('proposedTruncated' in entry).toBe(false);
  });

  it('the published client types compile against the server shape (type-level guard)', async () => {
    // A type-level guard: the client FixDiffEntry must NOT require the
    // removed side markers, and FixCycleDiff must carry entriesTruncated.
    // (This test fails to COMPILE if the contract drifts.)
    const entry: import('../../src/client/runs-api.js').FixDiffEntry = {
      relPath: 'src/main.txt',
      ordinal: 0,
      baseAvailable: true,
      proposedAvailable: true,
      baseContent: 'a',
      proposedContent: 'b',
      diff: '-a\n+b',
      diffTruncated: false,
    };
    const diff: FixCycleDiff = {
      available: true,
      entries: [entry],
      entriesTruncated: false,
    };
    expect(diff.entriesTruncated).toBe(false);
    expect(diff.entries![0]!.diff).toBe('-a\n+b');
  });
});
