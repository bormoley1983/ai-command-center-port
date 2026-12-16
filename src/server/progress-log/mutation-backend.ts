/**
 * F5-6 slice 2 — the verified mutation backend + capability gate
 * (ADR 0011 §6; F4 path-guard contract).
 *
 * A VERIFIED mutation backend preserves the directory identity THROUGH
 * creation, replacement and cleanup — i.e. identity-preserving
 * directory-relative (openat-style) operations: open the directory once,
 * verify the handle's device+inode identity against the pinned facts, and
 * create/replace/unlink RELATIVE TO THAT HANDLE, so a concurrent swap of
 * the pathname cannot redirect the mutation.
 *
 * Node's `node:fs` exposes PATHNAME-BASED operations only — there is no
 * directory-relative create/rename/unlink (no openat/renameat/unlinkat) —
 * so a verified backend is UNAVAILABLE on this runtime. The F4 path-guard
 * contract is explicit: "Handle-relative access (open once, verify the fd's
 * identity, operate through the fd) is the protection; where it is
 * unavailable the operation FAILS CLOSED." ADR 0011 §6/§7 concur: the writer
 * fails closed where the platform cannot provide the protection, and runtime
 * enablement stays gated on platform-specific F5-6 mutation evidence.
 *
 * Therefore `requireMutationBackend()` FAILS BEFORE ANY FILESYSTEM MUTATION
 * on this runtime: the projection/exclude writers surface a typed
 * `mutation-backend-unavailable` error and touch nothing. The staged
 * mechanism in safe-write.ts is the backend a verified platform would drive;
 * it is gated off here until such a backend (or the slice-4 platform
 * evidence) exists. This is the honest, contract-compliant state — not a
 * claimed "equivalent".
 */
import { ProgressLogError } from './types.js';

export interface MutationCapability {
  /** True only when an identity-preserving directory-relative backend exists. */
  available: boolean;
  reason: string;
}

/**
 * The verified mutation backend capability of the current runtime.
 *
 * `node:fs` is pathname-based (no openat/renameat/unlinkat), so an
 * identity-preserving directory-relative backend is NOT available. This is
 * the single source of truth for the capability gate.
 */
export function getMutationCapability(): MutationCapability {
  return {
    available: false,
    reason:
      'no identity-preserving directory-relative mutation backend on this runtime (node:fs is pathname-based; openat/renameat/unlinkat are unavailable)',
  };
}

/**
 * Require the verified mutation backend. FAILS BEFORE ANY FILESYSTEM
 * MUTATION when it is unavailable (the current runtime) — callers must call
 * this before touching the filesystem and surface the typed error.
 */
export function requireMutationBackend(): void {
  const capability = getMutationCapability();
  if (!capability.available) {
    throw new ProgressLogError(
      'mutation-backend-unavailable',
      `verified mutation backend unavailable — refusing to mutate: ${capability.reason}`,
    );
  }
}
