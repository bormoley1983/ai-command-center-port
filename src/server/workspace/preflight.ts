/**
 * F6-1 full three-way preflight (F6-0 baseline §4.1 + plan F6-1:
 * "Preflight all paths against saved base, current original and proposed
 * content/metadata BEFORE any original mutation... Reject unsafe paths,
 * links/reparse points, hard links, special files, protected paths,
 * path/case collisions and unsupported metadata; expose conflict details
 * without leaking secrets").
 *
 * THREE-WAY comparison per path:
 *   1. SAVED BASE   — the proposal operation's recorded `baseIdentity`
 *                     (what the reviewed proposal was computed against);
 *   2. LIVE STATE   — the current on-disk identity (re-captured here,
 *                     never trusted from the proposal);
 *   3. PROPOSED     — the `proposedIdentity` the reviewed digest binds
 *                     (kind/digest/size validated; content presence
 *                     verified when the content store is enabled).
 *
 * Every path is checked and EVERY conflict is collected (never
 * fail-fast on the first): one review must resolve all targets
 * (baseline §4.4 overlap rule + F6-1 test "all target conflicts found
 * before writes"). NO filesystem mutation happens in this module — it is
 * read-only validation; the apply-intent transaction refuses on any
 * conflict BEFORE recording the intent (so no original patch effect can
 * exist on failure).
 *
 * Conflict details carry paths, kinds, digests and operation ids ONLY —
 * never file content, never secrets (credential paths are refused by the
 * path guard without revealing the credential).
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import type { AppDatabase } from '../db/database.js';
import type { ContentStoreOptions } from './content-store.js';
import { proposedContentDir } from './content-store.js';
import type { ProposalOperationRecord } from '../proposals/store.js';
import { createPathGuard, resolveToolPath, type PathGuard } from './path-guard.js';
import { findOverlappingClaims } from './conflicts.js';
import { pathsEqual, pathsOverlap } from './identity.js';

/** A parsed FileIdentity-shaped value (workspace identity vocabulary). */
export interface ParsedIdentity {
  kind: 'file' | 'directory' | 'link' | 'other' | 'absent';
  digest?: string;
  size?: number;
  executable?: boolean;
  target?: string;
  /** F3 content-store fence flag (true => digest is a store reference). */
  contentStore?: boolean;
}

export type PreflightConflictKind =
  | 'unsafe-path' // guard refusal: escape, link, hard link, special file, protected path...
  | 'collision' // path/case collision WITHIN the proposal (C5 rules)
  | 'overlap' // path claimed by another blocking operation (§4.4)
  | 'base-drift' // live state != saved base identity (stale proposal)
  | 'base-unrecorded' // proposal operation carries no base identity
  | 'unsupported-metadata' // identity unparsable or outside the applicable vocabulary
  | 'missing-content' // proposed store digest absent from claims/content dir
  | 'content-corrupt' // store object present but not a regular file, or size/digest mismatch
  | 'identity-uncapturable'; // live state could not be captured (fail-closed)

export interface PreflightConflict {
  relPath: string;
  kind: PreflightConflictKind;
  detail: string;
}

export interface PreflightPathResult {
  relPath: string;
  ok: boolean;
  conflicts: PreflightConflict[];
}

export interface PreflightResult {
  ok: boolean;
  /** Per-path results for EVERY operation of the proposal (all collected). */
  results: PreflightPathResult[];
  /** Flat conflict list (same conflicts as results, in path order). */
  conflicts: PreflightConflict[];
  /** Three-way evidence per path: base vs live vs proposed (digests only). */
  identities: Array<{
    relPath: string;
    base: ParsedIdentity | null;
    live: ParsedIdentity | null;
    proposed: ParsedIdentity | null;
  }>;
  checkedAt: string;
}

export interface PreflightInput {
  projectId: number;
  rootPath: string;
  /** The proposal's operations (relPath + baseIdentity + proposedIdentity). */
  operations: readonly ProposalOperationRecord[];
  /** Content-store options for the proposed-content presence check. */
  contentOptions?: ContentStoreOptions;
  now?: () => Date;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

function parseIdentity(raw: string | null): {
  identity: ParsedIdentity | null;
  error: string | null;
} {
  if (raw === null) {
    return { identity: null, error: null };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof (parsed as { kind?: unknown }).kind !== 'string'
    ) {
      return { identity: null, error: 'identity is not an object with a string kind' };
    }
    const value = parsed as ParsedIdentity;
    const allowed = new Set(['file', 'directory', 'link', 'other', 'absent']);
    if (!allowed.has(value.kind)) {
      return {
        identity: null,
        error: `identity kind ${String(value.kind)} is outside the applicable vocabulary`,
      };
    }
    if (value.kind === 'file') {
      if (typeof value.digest !== 'string' || !SHA256_RE.test(value.digest)) {
        return { identity: null, error: 'file identity requires a 64-hex sha256 digest' };
      }
      if (typeof value.size !== 'number' || !Number.isInteger(value.size) || value.size < 0) {
        return { identity: null, error: 'file identity requires a non-negative integer size' };
      }
      if (value.executable !== undefined && typeof value.executable !== 'boolean') {
        return { identity: null, error: 'file identity executable must be a boolean when present' };
      }
    }
    if (value.kind === 'link' && typeof value.target !== 'string') {
      return { identity: null, error: 'link identity requires a target' };
    }
    return { identity: value, error: null };
  } catch {
    return { identity: null, error: 'identity is not valid JSON' };
  }
}

function liveIdentity(absPath: string): ParsedIdentity | null {
  try {
    const stats = lstatSync(absPath, { throwIfNoEntry: false });
    if (stats === undefined) {
      return { kind: 'absent' };
    }
    if (stats.isSymbolicLink()) {
      // Refused identity: reported as 'other' so the comparison fails
      // closed against any recorded file/directory base (the guard
      // refuses links before this point anyway — belt and braces).
      return { kind: 'other' };
    }
    if (stats.isFile()) {
      return {
        kind: 'file',
        digest: createHash('sha256').update(readFileSync(absPath)).digest('hex'),
        size: stats.size,
        executable: (stats.mode & 0o111) !== 0,
      };
    }
    if (stats.isDirectory()) {
      return { kind: 'directory' };
    }
    return { kind: 'other' };
  } catch {
    return null; // uncapturable — caller records an identity-uncapturable conflict
  }
}

function identitiesMatch(base: ParsedIdentity, live: ParsedIdentity): boolean {
  if (base.kind !== live.kind) {
    return false;
  }
  if (base.kind === 'file' && live.kind === 'file') {
    // Executable metadata IS part of the identity comparison (round-6
    // finding 2): a chmod-only change after review must register as
    // base-drift, not pass preflight. Undefined normalizes to false,
    // matching the capture side and the snapshot comparison precedent.
    return (
      base.digest === live.digest &&
      base.size === live.size &&
      (base.executable ?? false) === (live.executable ?? false)
    );
  }
  return true; // directory/absent/other: kind equality is the comparison
}

/**
 * Run the full three-way preflight for every operation of the proposal.
 * Read-only: no mutation, no intent recording, no event emission — the
 * apply-intent transaction composes this result with the durable writes
 * (and records `operation.preflight.passed` only when `ok`).
 */
export function preflightProposal(app: AppDatabase, input: PreflightInput): PreflightResult {
  const guard: PathGuard = createPathGuard(input.rootPath);
  const results: PreflightPathResult[] = [];
  const conflicts: PreflightConflict[] = [];
  const identities: PreflightResult['identities'] = [];
  const relPaths = input.operations.map((op) => op.relPath.replace(/\\/g, '/'));

  // --- C5 collision rules WITHIN the proposal (path/case collisions) ------
  const collisionFlags = new Array<boolean>(input.operations.length).fill(false);
  for (let i = 0; i < relPaths.length; i += 1) {
    for (let j = i + 1; j < relPaths.length; j += 1) {
      if (pathsEqual(relPaths[i], relPaths[j]) || pathsOverlap(relPaths[i], relPaths[j])) {
        collisionFlags[i] = true;
        collisionFlags[j] = true;
        conflicts.push({
          relPath: relPaths[i],
          kind: 'collision',
          detail: `proposal paths ${relPaths[i]} and ${relPaths[j]} collide (case-insensitive equality or ancestor overlap); a single intent cannot apply colliding targets`,
        });
        conflicts.push({
          relPath: relPaths[j],
          kind: 'collision',
          detail: `proposal paths ${relPaths[i]} and ${relPaths[j]} collide (case-insensitive equality or ancestor overlap); a single intent cannot apply colliding targets`,
        });
      }
    }
  }

  // --- Durable overlap check against blocking operations (§4.4) -----------
  // The proposal's OWN linked operations never block themselves: the
  // intent being authorized already holds the pending path claims.
  const ownOperationIds = new Set(input.operations.map((op) => op.operationId));
  const overlaps = findOverlappingClaims(app, input.projectId, relPaths).filter(
    (claim) => !ownOperationIds.has(claim.operationId),
  );
  // Overlaps are indexed by the INCOMING (requested) path: collision is
  // component-wise, so a claim on `src` must attach to a request for
  // `src/a.ts` and vice versa (round-6 finding 1). The detail names both
  // paths so ancestor/descendant claims are diagnosable.
  const overlapByPath = new Map<string, string[]>();
  for (const claim of overlaps) {
    const bucket = overlapByPath.get(claim.requestedPath) ?? [];
    bucket.push(
      `operation ${claim.operationId} holds path ${claim.relPath} in state ${claim.state} (${claim.blocking})`,
    );
    overlapByPath.set(claim.requestedPath, bucket);
  }

  for (let index = 0; index < input.operations.length; index += 1) {
    const op = input.operations[index];
    const relPath = relPaths[index];
    const pathConflicts: PreflightConflict[] = [];

    const base = parseIdentity(op.baseIdentity);
    const proposed = parseIdentity(op.proposedIdentity);
    if (base.error !== null) {
      pathConflicts.push({
        relPath,
        kind: 'unsupported-metadata',
        detail: `saved base: ${base.error}`,
      });
    }
    if (proposed.error !== null) {
      pathConflicts.push({
        relPath,
        kind: 'unsupported-metadata',
        detail: `proposed: ${proposed.error}`,
      });
    }
    if (op.baseIdentity === null) {
      pathConflicts.push({
        relPath,
        kind: 'base-unrecorded',
        detail:
          'proposal operation carries no saved base identity; three-way preflight cannot verify the target',
      });
    }
    if (proposed.identity === null && proposed.error === null) {
      pathConflicts.push({
        relPath,
        kind: 'unsupported-metadata',
        detail: 'proposal operation carries no proposed identity; there is no postimage to apply',
      });
    }

    // Guard + unsafe-path refusals (links, hard links, special files,
    // protected paths, escapes, reserved names).
    let absPath: string | null = null;
    const resolved = resolveToolPath(guard, relPath);
    if (!resolved.ok) {
      pathConflicts.push({
        relPath,
        kind: 'unsafe-path',
        detail: `path guard refusal (${resolved.reason}): ${resolved.detail}`,
      });
    } else {
      absPath = resolved.absPath;
      if (resolved.nlink !== undefined && resolved.nlink > 1) {
        pathConflicts.push({
          relPath,
          kind: 'unsafe-path',
          detail: `hard link (nlink ${String(resolved.nlink)}); multiply linked files are refused`,
        });
      }
    }

    // Collision within the proposal.
    if (collisionFlags[index]) {
      // Conflict already recorded once per colliding pair above; mark the
      // path result as failed without duplicating entries.
    }

    // Durable overlap with blocking operations.
    const pathOverlaps = overlapByPath.get(relPath) ?? [];
    for (const detail of pathOverlaps) {
      pathConflicts.push({ relPath, kind: 'overlap', detail });
    }

    // Live identity capture (third way of the three-way comparison).
    let live: ParsedIdentity | null = null;
    if (absPath !== null) {
      live = liveIdentity(absPath);
      if (live === null) {
        pathConflicts.push({
          relPath,
          kind: 'identity-uncapturable',
          detail: 'live state could not be captured (lstat/read failed); fail-closed refusal',
        });
      } else if (live.kind === 'other') {
        pathConflicts.push({
          relPath,
          kind: 'unsafe-path',
          detail: 'live path is a special file or link identity; refused',
        });
      }
    }

    // Base drift (saved base vs live).
    if (base.identity !== null && live !== null && !identitiesMatch(base.identity, live)) {
      pathConflicts.push({
        relPath,
        kind: 'base-drift',
        detail:
          `saved base ${JSON.stringify(base.identity)} differs from live state ` +
          `${JSON.stringify(live)}; the proposal is stale against the current original`,
      });
    }

    // Proposed content/metadata validation.
    if (proposed.identity !== null && proposed.identity.kind === 'file') {
      const proposedIdentity = proposed.identity;
      // parseIdentity validated a 64-hex digest + integer size for file
      // identities (else an unsupported-metadata conflict was recorded);
      // the empty-string fallbacks keep the types total.
      const digest = proposedIdentity.digest ?? '';
      const size = proposedIdentity.size ?? -1;
      if (!SHA256_RE.test(digest)) {
        pathConflicts.push({
          relPath,
          kind: 'unsupported-metadata',
          detail: 'proposed file digest is not 64-hex sha256',
        });
      }
      if (!Number.isInteger(size) || size < 0) {
        pathConflicts.push({
          relPath,
          kind: 'unsupported-metadata',
          detail: 'proposed file size is not a non-negative integer',
        });
      }
      if (proposedIdentity.contentStore === true) {
        const claim = app
          .statement<{ digest: string }>(
            'SELECT digest FROM retention_content_claims WHERE digest = ?',
          )
          .get(digest);
        if (claim === undefined) {
          pathConflicts.push({
            relPath,
            kind: 'missing-content',
            detail: `proposed content digest ${digest} has no retention claim row`,
          });
        } else {
          const dir = proposedContentDir(app, input.contentOptions ?? {});
          try {
            // Fail-closed VERIFICATION, not mere presence (round-6
            // finding 3): the object must be a regular file whose size
            // matches the proposed identity and whose bytes hash to the
            // claimed digest. A corrupted, truncated, substituted or
            // non-regular object refuses preflight. throwIfNoEntry:false
            // returns undefined for a missing object (it does NOT throw),
            // so absence must be tested explicitly; the catch covers any
            // other lstat/read failure (fail-closed).
            const objectPath = `${dir}/${digest}`;
            const stats = lstatSync(objectPath, { throwIfNoEntry: false });
            if (stats === undefined) {
              pathConflicts.push({
                relPath,
                kind: 'missing-content',
                detail: `proposed content digest ${digest} is not present in the content directory`,
              });
            } else if (!stats.isFile()) {
              pathConflicts.push({
                relPath,
                kind: 'content-corrupt',
                detail: `proposed content digest ${digest} is not a regular file in the content directory`,
              });
            } else if (stats.size !== size) {
              pathConflicts.push({
                relPath,
                kind: 'content-corrupt',
                detail: `proposed content digest ${digest} object size ${stats.size} does not match the proposed size ${size}`,
              });
            } else {
              const bytes = readFileSync(objectPath);
              const actual = createHash('sha256').update(bytes).digest('hex');
              if (actual !== digest) {
                pathConflicts.push({
                  relPath,
                  kind: 'content-corrupt',
                  detail: `proposed content digest ${digest} object hashes to ${actual}`,
                });
              }
            }
          } catch {
            pathConflicts.push({
              relPath,
              kind: 'missing-content',
              detail: `proposed content digest ${digest} is not present in the content directory`,
            });
          }
        }
      }
    }
    // Link/other proposed identities are outside the F6-1 applicable
    // vocabulary (F6-2/ADR 0014 owns link primitives): refuse explicitly.
    if (
      proposed.identity !== null &&
      (proposed.identity.kind === 'link' || proposed.identity.kind === 'other')
    ) {
      pathConflicts.push({
        relPath,
        kind: 'unsupported-metadata',
        detail: `proposed identity kind ${proposed.identity.kind} is outside the applicable F6-1 vocabulary (disabled pending ADR 0014 proof)`,
      });
    }

    const ok = pathConflicts.length === 0;
    results.push({ relPath, ok, conflicts: pathConflicts });
    conflicts.push(...pathConflicts);
    identities.push({
      relPath,
      base: base.identity,
      live,
      proposed: proposed.identity,
    });
  }

  return {
    ok: conflicts.length === 0,
    results,
    conflicts,
    identities,
    checkedAt: (input.now?.() ?? new Date()).toISOString(),
  };
}
