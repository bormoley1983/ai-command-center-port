/**
 * F6-1 effective workspace policy binding (round-7 finding 2).
 *
 * The acceptance intent must bind the ACTUAL effective workspace policy
 * (exclusion rules + volume case rules) — not a constant label. This
 * module resolves the current policy, gives it a stable identity
 * (sha256 digest of its canonical form), and lets the preflight guard
 * and the apply-intent transaction share ONE resolved object.
 *
 * Canonical form (digest basis): exclusion components sorted, joined
 * with "\n", plus the case-sensitivity flag. Two policies with the same
 * effective rules hash identically; a narrowed policy (extra exclusion
 * components or flipped case rule) changes the digest, so a persisted
 * intent digest no longer matches the live policy and the mismatch is
 * detectable (refuse/re-review), never silent.
 */
import { createHash } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { DEFAULT_EXCLUSIONS, exclusionsForProject, type ExclusionRule } from './exclusions.js';
import { privateDataDirFor } from './registration.js';

/** The platform's case-sensitivity default (case-insensitive on Windows). */
function platformCaseSensitive(): boolean {
  return process.platform !== 'win32';
}

export interface EffectivePolicy {
  /** The exclusion rules in force (static policy + private-data entry). */
  readonly exclusionRules: readonly ExclusionRule[];
  /** Whether the volume distinguishes case (name matching / collisions). */
  readonly caseSensitive: boolean;
  /** sha256 of the canonical policy form — the policy's identity. */
  readonly digest: string;
}

export interface ResolvePolicyOptions {
  /** Override the private data directory (tests isolate sandboxes). */
  privateDataDir?: string | null;
  /** Override the platform case-sensitivity default (tests / probes). */
  caseSensitive?: boolean;
  /**
   * Full exclusion-rule override (tests). When absent, the rule set is
   * the static policy plus the project private-data entry derived from
   * `privateDataDir` (or the database's own private directory).
   */
  exclusionRules?: readonly ExclusionRule[];
}

/** Canonical policy form -> digest (the policy's identity). */
export function policyDigest(
  exclusionRules: readonly ExclusionRule[],
  caseSensitive: boolean,
): string {
  const components = exclusionRules
    .map((rule) => rule.component)
    .slice()
    .sort();
  const canonical = `${caseSensitive ? 'case-sensitive' : 'case-insensitive'}\n${components.join('\n')}`;
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Resolve the CURRENT effective workspace policy.
 *
 * - `options.exclusionRules` wins when given (test injection);
 * - otherwise: DEFAULT_EXCLUSIONS + the private-data entry for
 *   `options.privateDataDir` (or `privateDataDirFor(app)`; null for an
 *   in-memory database — nothing on disk to protect).
 * - case rules: `options.caseSensitive` or the platform default.
 */
export function resolveEffectivePolicy(
  app: AppDatabase,
  options: ResolvePolicyOptions = {},
): EffectivePolicy {
  let exclusionRules: readonly ExclusionRule[];
  if (options.exclusionRules !== undefined) {
    exclusionRules = options.exclusionRules;
  } else {
    const privateDataDir =
      options.privateDataDir !== undefined ? options.privateDataDir : privateDataDirFor(app);
    if (privateDataDir === null || privateDataDir === undefined) {
      exclusionRules = DEFAULT_EXCLUSIONS;
    } else {
      const project = exclusionsForProject(privateDataDir);
      exclusionRules = [...project.static, project.privateData];
    }
  }
  const caseSensitive = options.caseSensitive ?? platformCaseSensitive();
  return {
    exclusionRules,
    caseSensitive,
    digest: policyDigest(exclusionRules, caseSensitive),
  };
}

/**
 * Persistable snapshot of the resolved policy (stored in the operation's
 * authorized input identity so the binding survives the transaction).
 */
export function policySnapshot(policy: EffectivePolicy): {
  digest: string;
  caseSensitive: boolean;
  exclusions: string[];
} {
  return {
    digest: policy.digest,
    caseSensitive: policy.caseSensitive,
    exclusions: policy.exclusionRules
      .map((rule) => rule.component)
      .slice()
      .sort(),
  };
}
