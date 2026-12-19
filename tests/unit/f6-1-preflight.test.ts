/**
 * F6-1 three-way preflight — unit tests.
 *
 * Covers `preflightProposal` (F6-0 baseline §4.3; plan F6-1): the full
 * base vs live vs proposed comparison WITHOUT writing originals, across
 * every conflict kind the module can emit: unsafe-path, collision,
 * overlap, base-drift, base-unrecorded, unsupported-metadata,
 * missing-content, plus the passing path and the three-way evidence
 * record. Read-only guarantee is asserted by content comparison.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import type { ProposalOperationRecord } from '../../src/server/proposals/store.js';
import { preflightProposal, type PreflightResult } from '../../src/server/workspace/preflight.js';

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let projectId: number;

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Build a proposal-operation record fixture (plain object shape). */
function op(
  overrides: Partial<ProposalOperationRecord> & { relPath: string },
  ordinal = 0,
): ProposalOperationRecord {
  return {
    id: ordinal + 1,
    proposalId: 'proposal-1',
    ordinal,
    operationId: `op-${ordinal + 1}`,
    baseIdentity: null,
    proposedIdentity: null,
    ...overrides,
  };
}

function fileIdentity(content: string | Buffer): string {
  return JSON.stringify({
    kind: 'file',
    digest: sha256(content),
    size: Buffer.byteLength(content),
    executable: false,
  });
}

/** Build an EffectivePolicy fixture for guard-enforcement tests. */
function policyFixture(
  exclusionRules: readonly { component: string; reason: string }[],
  caseSensitive: boolean,
): import('../../src/server/workspace/policy.js').EffectivePolicy {
  return {
    exclusionRules,
    caseSensitive,
    digest: sha256(`fixture:${caseSensitive}:${exclusionRules.map((r) => r.component).join(',')}`),
  };
}

function run(
  operations: readonly ProposalOperationRecord[],
  contentOptions?: { privateDataDir?: string },
  policy?: import('../../src/server/workspace/policy.js').EffectivePolicy,
): PreflightResult {
  return preflightProposal(app, {
    projectId,
    rootPath: workspaceRoot,
    operations,
    contentOptions,
    policy,
    now: () => new Date('2026-12-07T12:00:00.000Z'),
  });
}

/** Seed a blocking operation with a path claim directly (durable state fixture). */
function seedBlockingClaim(relPath: string, state: string, operationId = 'op-blocking'): void {
  const cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
  const runId = Number(
    app
      .statement(
        "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (?, ?, 'feature', 'executing', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(cardId, projectId).lastInsertRowid,
  );
  app
    .statement(
      `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at) VALUES (?, 'file_apply', ?, ?, 'intent', '2026-12-06T00:00:00.000Z')`,
    )
    .run(operationId, runId, projectId);
  app
    .statement(`INSERT INTO operation_paths (operation_id, rel_path, state) VALUES (?, ?, ?)`)
    .run(operationId, relPath, state);
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'f6-1-preflight-')));
  workspaceRoot = join(sandboxRoot, 'workspace');
  mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(workspaceRoot).lastInsertRowid,
  );
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

describe('passing three-way preflight', () => {
  it('passes when base matches live and the proposed file identity is valid', () => {
    const original = 'original content\n';
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), original);
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity(original),
        proposedIdentity: fileIdentity('proposed content\n'),
      }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.conflicts).toEqual([]);
    expect(result.checkedAt).toBe('2026-12-07T12:00:00.000Z');
  });

  it('records the three-way evidence (base vs live vs proposed) per path', () => {
    const original = 'original content\n';
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), original);
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity(original),
        proposedIdentity: fileIdentity('proposed content\n'),
      }),
    ]);
    expect(result.identities).toHaveLength(1);
    const evidence = result.identities[0];
    expect(evidence.relPath).toBe('src/a.ts');
    expect(evidence.base).toEqual({
      kind: 'file',
      digest: sha256(original),
      size: Buffer.byteLength(original),
      executable: false,
    });
    expect(evidence.live).toEqual({
      kind: 'file',
      digest: sha256(original),
      size: Buffer.byteLength(original),
      executable: false,
    });
    expect(evidence.proposed).toEqual({
      kind: 'file',
      digest: sha256('proposed content\n'),
      size: Buffer.byteLength('proposed content\n'),
      executable: false,
    });
  });

  it('passes for an absent base with an absent live path (creation proposal)', () => {
    const result = run([
      op({
        relPath: 'src/new.ts',
        baseIdentity: JSON.stringify({ kind: 'absent' }),
        proposedIdentity: fileIdentity('new file\n'),
      }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.identities[0]?.live).toEqual({ kind: 'absent' });
  });

  it('passes for a directory base that matches a live directory', () => {
    mkdirSync(join(workspaceRoot, 'src', 'dir'));
    const result = run([
      op({
        relPath: 'src/dir',
        baseIdentity: JSON.stringify({ kind: 'directory' }),
        proposedIdentity: JSON.stringify({ kind: 'directory' }),
      }),
    ]);
    expect(result.ok).toBe(true);
  });

  it('never writes or modifies originals (read-only guarantee)', () => {
    const original = 'must stay untouched\n';
    const target = join(workspaceRoot, 'src', 'a.ts');
    writeFileSync(target, original);
    const before = readFileSync(target);
    run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity(original),
        proposedIdentity: fileIdentity('proposed content\n'),
      }),
    ]);
    expect(readFileSync(target).equals(before)).toBe(true);
  });
});

describe('unsupported-metadata conflicts (identity vocabulary)', () => {
  it('refuses a base identity that is not valid JSON', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: 'not json',
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'unsupported-metadata',
      detail: 'saved base: identity is not valid JSON',
    });
  });

  it('refuses a base identity that is not an object with a string kind', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: '"plain string"',
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.conflicts[0]?.detail).toBe(
      'saved base: identity is not an object with a string kind',
    );
  });

  it('refuses an identity kind outside the applicable vocabulary', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: JSON.stringify({ kind: 'socket' }),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.conflicts[0]?.detail).toBe(
      'saved base: identity kind socket is outside the applicable vocabulary',
    );
  });

  it('refuses a file base identity without a 64-hex sha256 digest', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: JSON.stringify({ kind: 'file', digest: 'nope', size: 1 }),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.conflicts[0]?.detail).toBe(
      'saved base: file identity requires a 64-hex sha256 digest',
    );
  });

  it('refuses a file base identity without a non-negative integer size', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: JSON.stringify({ kind: 'file', digest: sha256('x'), size: -1 }),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.conflicts[0]?.detail).toBe(
      'saved base: file identity requires a non-negative integer size',
    );
  });

  it('refuses a file base identity with a non-boolean executable', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: JSON.stringify({
          kind: 'file',
          digest: sha256('x'),
          size: 1,
          executable: 'yes',
        }),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.conflicts[0]?.detail).toBe(
      'saved base: file identity executable must be a boolean when present',
    );
  });

  it('refuses a link identity without a target', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: JSON.stringify({ kind: 'link' }),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.conflicts[0]?.detail).toBe('saved base: link identity requires a target');
  });

  it('refuses a proposed identity that fails the same vocabulary checks', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: JSON.stringify({ kind: 'file', digest: 'short', size: 1 }),
      }),
    ]);
    expect(result.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'unsupported-metadata',
      detail: 'proposed: file identity requires a 64-hex sha256 digest',
    });
  });

  it('refuses a proposal operation with no proposed identity (no postimage to apply)', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({ relPath: 'src/a.ts', baseIdentity: fileIdentity('x'), proposedIdentity: null }),
    ]);
    expect(result.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'unsupported-metadata',
      detail: 'proposal operation carries no proposed identity; there is no postimage to apply',
    });
  });

  it('refuses proposed link and other identities (disabled pending ADR 0014 proof)', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const linkResult = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: JSON.stringify({ kind: 'link', target: 'elsewhere' }),
      }),
    ]);
    expect(linkResult.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'unsupported-metadata',
      detail:
        'proposed identity kind link is outside the applicable F6-1 vocabulary (disabled pending ADR 0014 proof)',
    });
    const otherResult = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: JSON.stringify({ kind: 'other' }),
      }),
    ]);
    expect(otherResult.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'unsupported-metadata',
      detail:
        'proposed identity kind other is outside the applicable F6-1 vocabulary (disabled pending ADR 0014 proof)',
    });
  });
});

describe('base-unrecorded conflict', () => {
  it('refuses an operation whose saved base identity is null', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({ relPath: 'src/a.ts', baseIdentity: null, proposedIdentity: fileIdentity('y') }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'base-unrecorded',
      detail:
        'proposal operation carries no saved base identity; three-way preflight cannot verify the target',
    });
  });
});

describe('unsafe-path conflicts', () => {
  it('refuses a path that escapes the workspace root (guard refusal)', () => {
    const result = run([
      op({
        relPath: '../escape.ts',
        baseIdentity: JSON.stringify({ kind: 'absent' }),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.conflicts[0]?.kind).toBe('unsafe-path');
    expect(result.conflicts[0]?.detail).toContain('path guard refusal');
  });

  it('refuses a hard-linked target (nlink > 1)', () => {
    const target = join(workspaceRoot, 'src', 'a.ts');
    const hardlink = join(workspaceRoot, 'src', 'a-hard.ts');
    writeFileSync(target, 'x');
    linkSync(target, hardlink);
    const result = run([
      op({
        relPath: 'src/a-hard.ts',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.ok).toBe(false);
    // The path guard refuses multiply linked files before the nlink
    // re-check inside preflight (belt and braces on both layers).
    expect(result.conflicts).toContainEqual({
      relPath: 'src/a-hard.ts',
      kind: 'unsafe-path',
      detail: expect.stringContaining('path guard refusal (hard-link)'),
    });
  });

  it('refuses a live symlink identity (reported as other, fail-closed)', () => {
    const target = join(workspaceRoot, 'src', 'real.ts');
    const link = join(workspaceRoot, 'src', 'linked.ts');
    writeFileSync(target, 'x');
    try {
      symlinkSync(target, link);
    } catch {
      // Symlink creation can require privileges on some Windows setups;
      // the guard refusal for links is covered by the guard tests.
      return;
    }
    const result = run([
      op({
        relPath: 'src/linked.ts',
        baseIdentity: JSON.stringify({ kind: 'other' }),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.ok).toBe(false);
    // The guard refuses the link at resolve time (detail: `path guard
    // refusal (...)`) on platforms where symlink creation succeeds; the
    // live-capture belt-and-braces refusal uses the other detail. Either
    // way the path is an unsafe-path refusal.
    const linkConflict = result.conflicts.find(
      (c) => c.relPath === 'src/linked.ts' && c.kind === 'unsafe-path',
    );
    expect(linkConflict).toBeDefined();
    expect(linkConflict?.detail).toMatch(/path guard refusal|special file or link identity/);
  });
});

describe('collision conflicts (within the proposal)', () => {
  it('refuses case-insensitive path collisions within one proposal', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    // Case folding follows the caller-resolved policy (default is the
    // platform rule), so pin a case-insensitive policy explicitly — the
    // collision must be refused on case-sensitive hosts too.
    const result = run(
      [
        op({
          relPath: 'src/a.ts',
          baseIdentity: fileIdentity('x'),
          proposedIdentity: fileIdentity('y'),
        }),
        op(
          {
            relPath: 'src/A.ts',
            baseIdentity: fileIdentity('x'),
            proposedIdentity: fileIdentity('z'),
          },
          1,
        ),
      ],
      undefined,
      policyFixture([], false),
    );
    expect(result.ok).toBe(false);
    const collisions = result.conflicts.filter((c) => c.kind === 'collision');
    expect(collisions).toHaveLength(2); // one entry per colliding path
    expect(collisions[0]?.detail).toContain(
      'collide (case-insensitive equality or ancestor overlap)',
    );
  });

  it('refuses ancestor-overlapping paths within one proposal', () => {
    mkdirSync(join(workspaceRoot, 'src', 'dir'));
    const result = run([
      op({
        relPath: 'src/dir',
        baseIdentity: JSON.stringify({ kind: 'directory' }),
        proposedIdentity: JSON.stringify({ kind: 'directory' }),
      }),
      op(
        {
          relPath: 'src/dir/child.ts',
          baseIdentity: JSON.stringify({ kind: 'absent' }),
          proposedIdentity: fileIdentity('y'),
        },
        1,
      ),
    ]);
    expect(result.ok).toBe(false);
    expect(result.conflicts.filter((c) => c.kind === 'collision')).toHaveLength(2);
  });

  it('allows disjoint sibling paths in one proposal', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'a');
    writeFileSync(join(workspaceRoot, 'src', 'b.ts'), 'b');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity('a'),
        proposedIdentity: fileIdentity('a2'),
      }),
      op(
        {
          relPath: 'src/b.ts',
          baseIdentity: fileIdentity('b'),
          proposedIdentity: fileIdentity('b2'),
        },
        1,
      ),
    ]);
    expect(result.ok).toBe(true);
    expect(result.results).toHaveLength(2);
  });
});

describe('overlap conflicts (durable blocking claims)', () => {
  it('refuses a path claimed by another blocking operation (active claim)', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    seedBlockingClaim('src/a.ts', 'pending');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'overlap',
      detail: 'operation op-blocking holds path src/a.ts in state pending (active-claim)',
    });
  });

  it('refuses a path with unresolved evidence on another operation', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    seedBlockingClaim('src/a.ts', 'uncertain', 'op-evidence');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'overlap',
      detail: 'operation op-evidence holds path src/a.ts in state uncertain (unresolved-evidence)',
    });
  });

  it('does not self-block: the proposal owns the pending claim', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    seedBlockingClaim('src/a.ts', 'pending', 'op-1'); // the proposal's OWN operation id
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.conflicts.filter((c) => c.kind === 'overlap')).toEqual([]);
  });

  it('passes when a released operation still holds a historical verified claim', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    seedBlockingClaim('src/a.ts', 'completed', 'op-released');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    // 'completed' is not an active claim state and has no unresolved evidence
    // => listBlockingOperations does not return it => no overlap.
    expect(result.conflicts.filter((c) => c.kind === 'overlap')).toEqual([]);
  });
});

describe('base-drift conflicts', () => {
  it('refuses when the live file content differs from the saved base', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'changed behind the proposal');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity('original'),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'base-drift',
      detail: expect.stringContaining('differs from live state'),
    });
  });

  it('refuses when the live kind differs from the saved base kind', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: JSON.stringify({ kind: 'absent' }),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'base-drift',
      detail: expect.stringContaining('differs from live state'),
    });
  });

  it('refuses when a saved file base meets a live directory', () => {
    mkdirSync(join(workspaceRoot, 'src', 'dir'));
    const result = run([
      op({
        relPath: 'src/dir',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.conflicts.some((c) => c.kind === 'base-drift')).toBe(true);
  });
});

describe('missing-content conflicts (content-store fence)', () => {
  const digest = sha256('stored bytes');

  it('refuses a proposed store digest with no retention claim row', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run(
      [
        op({
          relPath: 'src/a.ts',
          baseIdentity: fileIdentity('x'),
          proposedIdentity: JSON.stringify({
            kind: 'file',
            digest,
            size: Buffer.byteLength('stored bytes'),
            contentStore: true,
          }),
        }),
      ],
      { privateDataDir: sandboxRoot },
    );
    expect(result.ok).toBe(false);
    expect(result.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'missing-content',
      detail: `proposed content digest ${digest} has no retention claim row`,
    });
  });

  it('refuses a claimed digest whose bytes are absent from the content directory', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    app
      .statement(
        `INSERT INTO retention_content_claims (digest, status, created_at, updated_at) VALUES (?, 'claimed', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      )
      .run(digest);
    const result = run(
      [
        op({
          relPath: 'src/a.ts',
          baseIdentity: fileIdentity('x'),
          proposedIdentity: JSON.stringify({
            kind: 'file',
            digest,
            size: Buffer.byteLength('stored bytes'),
            contentStore: true,
          }),
        }),
      ],
      { privateDataDir: sandboxRoot },
    );
    expect(result.conflicts).toContainEqual({
      relPath: 'src/a.ts',
      kind: 'missing-content',
      detail: `proposed content digest ${digest} is not present in the content directory`,
    });
  });

  it('passes when the claim row and the content object are both present', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    app
      .statement(
        `INSERT INTO retention_content_claims (digest, status, created_at, updated_at) VALUES (?, 'claimed', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      )
      .run(digest);
    const contentDir = join(sandboxRoot, 'proposal-content');
    mkdirSync(contentDir, { recursive: true });
    writeFileSync(join(contentDir, digest), 'stored bytes');
    const result = run(
      [
        op({
          relPath: 'src/a.ts',
          baseIdentity: fileIdentity('x'),
          proposedIdentity: JSON.stringify({
            kind: 'file',
            digest,
            size: Buffer.byteLength('stored bytes'),
            contentStore: true,
          }),
        }),
      ],
      { privateDataDir: sandboxRoot },
    );
    expect(result.conflicts.filter((c) => c.kind === 'missing-content')).toEqual([]);
  });

  it('refuses a claimed digest whose object hashes to different bytes (finding 3)', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    app
      .statement(
        `INSERT INTO retention_content_claims (digest, status, created_at, updated_at) VALUES (?, 'claimed', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      )
      .run(digest);
    const contentDir = join(sandboxRoot, 'proposal-content');
    mkdirSync(contentDir, { recursive: true });
    // Same size as the proposal (12 bytes) so the SIZE check passes and the
    // DIGEST check is the one that fails — same length, different bytes.
    writeFileSync(join(contentDir, digest), 'corrupted!!!'); // exactly 12 bytes
    const result = run(
      [
        op({
          relPath: 'src/a.ts',
          baseIdentity: fileIdentity('x'),
          proposedIdentity: JSON.stringify({
            kind: 'file',
            digest,
            size: Buffer.byteLength('stored bytes'),
            contentStore: true,
          }),
        }),
      ],
      { privateDataDir: sandboxRoot },
    );
    expect(result.ok).toBe(false);
    const corrupt = result.conflicts.filter(
      (c) => c.kind === 'content-corrupt' && c.relPath === 'src/a.ts',
    );
    expect(corrupt).toHaveLength(1);
    expect(corrupt[0]?.detail).toContain('object hashes to');
    expect(corrupt[0]?.detail).toContain(digest);
  });

  it('refuses a claimed digest whose object size does not match the proposal (finding 3)', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    app
      .statement(
        `INSERT INTO retention_content_claims (digest, status, created_at, updated_at) VALUES (?, 'claimed', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      )
      .run(digest);
    const contentDir = join(sandboxRoot, 'proposal-content');
    mkdirSync(contentDir, { recursive: true });
    // Correct bytes, but the proposal claims a different size.
    writeFileSync(join(contentDir, digest), 'stored bytes');
    const result = run(
      [
        op({
          relPath: 'src/a.ts',
          baseIdentity: fileIdentity('x'),
          proposedIdentity: JSON.stringify({
            kind: 'file',
            digest,
            size: Buffer.byteLength('stored bytes') + 1,
            contentStore: true,
          }),
        }),
      ],
      { privateDataDir: sandboxRoot },
    );
    expect(result.ok).toBe(false);
    const corrupt = result.conflicts.filter(
      (c) => c.kind === 'content-corrupt' && c.detail.includes('does not match the proposed size'),
    );
    expect(corrupt).toHaveLength(1);
  });

  it('refuses a claimed digest path that is not a regular file (finding 3)', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    app
      .statement(
        `INSERT INTO retention_content_claims (digest, status, created_at, updated_at) VALUES (?, 'claimed', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      )
      .run(digest);
    // A directory stands where the content object should be.
    mkdirSync(join(sandboxRoot, 'proposal-content', digest), { recursive: true });
    const result = run(
      [
        op({
          relPath: 'src/a.ts',
          baseIdentity: fileIdentity('x'),
          proposedIdentity: JSON.stringify({
            kind: 'file',
            digest,
            size: Buffer.byteLength('stored bytes'),
            contentStore: true,
          }),
        }),
      ],
      { privateDataDir: sandboxRoot },
    );
    expect(result.ok).toBe(false);
    const corrupt = result.conflicts.filter(
      (c) =>
        c.kind === 'content-corrupt' &&
        c.detail.includes('not a regular file in the content directory'),
    );
    expect(corrupt).toHaveLength(1);
  });

  it('does not consult the content store for plain (non-store) proposed identities', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    // No contentOptions at all: a plain proposed identity must still pass.
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: fileIdentity('y'),
      }),
    ]);
    expect(result.ok).toBe(true);
  });
});

describe('multi-operation results', () => {
  it('collects per-path results for EVERY operation and a flat conflict list in path order', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run([
      op({
        relPath: 'src/a.ts',
        baseIdentity: fileIdentity('x'),
        proposedIdentity: fileIdentity('y'),
      }),
      op({ relPath: 'src/missing.ts', baseIdentity: null, proposedIdentity: fileIdentity('z') }, 1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.results.map((r) => r.relPath)).toEqual(['src/a.ts', 'src/missing.ts']);
    expect(result.results[0]?.ok).toBe(true);
    expect(result.results[1]?.ok).toBe(false);
    expect(result.conflicts.map((c) => c.relPath)).toEqual(['src/missing.ts']);
    expect(result.identities.map((i) => i.relPath)).toEqual(['src/a.ts', 'src/missing.ts']);
  });
});

describe('caller-resolved effective policy enforcement (round-7 finding 2)', () => {
  it('the guard enforces the caller-resolved exclusion rules on every reviewed path', () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    // A policy that protects 'src' refuses the reviewed path even though
    // the platform default would allow it.
    const result = run(
      [
        op({
          relPath: 'src/a.ts',
          baseIdentity: fileIdentity('x'),
          proposedIdentity: fileIdentity('y'),
        }),
      ],
      undefined,
      policyFixture([{ component: 'src', reason: 'narrowed test policy' }], true),
    );
    expect(result.ok).toBe(false);
    const unsafe = result.conflicts.filter(
      (c) => c.kind === 'unsafe-path' && c.detail.includes('protected'),
    );
    expect(unsafe).toHaveLength(1);
    expect(unsafe[0]?.relPath).toBe('src/a.ts');
  });

  it("a caller policy that does NOT protect the path lets it pass (rules are the caller's, not only platform defaults)", () => {
    writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
    const result = run(
      [
        op({
          relPath: 'src/a.ts',
          baseIdentity: fileIdentity('x'),
          proposedIdentity: fileIdentity('y'),
        }),
      ],
      undefined,
      policyFixture([{ component: 'node_modules', reason: 'narrowed test policy' }], true),
    );
    expect(result.ok).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')(
  'bounded special-file handling (round-9 review finding)',
  () => {
    // POSIX-only: mkfifo is unavailable on Windows and the Windows branch
    // of both opens uses flag 0 for O_NONBLOCK. The special-file IDENTITY
    // logic is covered cross-platform by the mocked-fs suite; these tests
    // pin the real-filesystem guarantee that a planted FIFO can never hang
    // the preflight transaction: opens return immediately under O_NONBLOCK
    // and the comparison fails closed.

    function makeFifo(path: string): void {
      execFileSync('mkfifo', [path]);
    }

    it('opens a real FIFO with the capture flags without blocking', () => {
      const fifoPath = join(sandboxRoot, 'swap-fifo');
      makeFifo(fifoPath);
      const started = Date.now();
      const fd = openSync(
        fifoPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const elapsed = Date.now() - started;
      const stats = fstatSync(fd);
      closeSync(fd);
      expect(elapsed).toBeLessThan(2000);
      expect(stats.isFIFO()).toBe(true);
    });

    it('refuses a FIFO planted at the workspace target without hanging', () => {
      makeFifo(join(workspaceRoot, 'src', 'a.ts'));
      const started = Date.now();
      const result = run([
        op({
          relPath: 'src/a.ts',
          baseIdentity: fileIdentity('x'),
          proposedIdentity: fileIdentity('y'),
        }),
      ]);
      expect(Date.now() - started).toBeLessThan(4000);
      expect(result.ok).toBe(false);
      expect(
        result.conflicts.some((c) => c.kind === 'unsafe-path' && c.relPath === 'src/a.ts'),
      ).toBe(true);
    });

    it('refuses a FIFO planted as the content object without hanging (content-corrupt)', () => {
      writeFileSync(join(workspaceRoot, 'src', 'a.ts'), 'x');
      const digest = sha256('stored bytes');
      app
        .statement(
          `INSERT INTO retention_content_claims (digest, status, created_at, updated_at) VALUES (?, 'claimed', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
        )
        .run(digest);
      const contentDir = join(sandboxRoot, 'proposal-content');
      mkdirSync(contentDir, { recursive: true });
      makeFifo(join(contentDir, digest));
      const started = Date.now();
      const result = run(
        [
          op({
            relPath: 'src/a.ts',
            baseIdentity: fileIdentity('x'),
            proposedIdentity: JSON.stringify({
              kind: 'file',
              digest,
              size: Buffer.byteLength('stored bytes'),
              contentStore: true,
            }),
          }),
        ],
        { privateDataDir: sandboxRoot },
      );
      expect(Date.now() - started).toBeLessThan(4000);
      expect(result.conflicts).toContainEqual({
        relPath: 'src/a.ts',
        kind: 'content-corrupt',
        detail: `proposed content digest ${digest} is not a regular file in the content directory`,
      });
    });
  },
);
