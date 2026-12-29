/**
 * OS-backed containment adapter seam (F4 review #1, P1).
 *
 * The finding: contained mode checked the spawn/termination/group-kill
 * capabilities and then launched an ORDINARY subprocess. A verified
 * tree kill does not restrict what the process can ACCESS before
 * termination — filesystem and network containment were never enforced.
 *
 * The contract this module establishes:
 *
 * - CONTAINED MODE REQUIRES AN OS-BACKED CONTAINMENT ADAPTER. An
 *   adapter provides real isolation (e.g. a restricted token /
 *   AppContainer on Windows, namespaces / bubblewrap on Linux) and is
 *   the ONLY sanctioned way to launch a contained child. Spawn +
 *   termination capabilities alone never enable contained mode.
 *
 * - AN ADAPTER COUNTS ONLY WHEN VERIFIED. `verified` is true only when
 *   the adapter's isolation was proven on the CURRENT host by a live
 *   verification (the adapter's own probe — an adapter must not claim
 *   verification by construction). Unverified adapters fail closed.
 *
 * - NO VERIFIED ADAPTER SHIPS IN THIS MILESTONE. `getContainmentAdapter`
 *   returns undefined on every platform: contained mode is UNAVAILABLE
 *   (the gate refuses with a typed 409 the orchestration turns into a
 *   run pause — M0-04: "Surface a pause when containment is
 *   unavailable"). Adapters land with the F4.6 worker-execution work;
 *   each carries its own live verification before `verified` may be
 *   true. The `process.containment` capability probe reports the same
 *   fact for the capability report/UI.
 *
 * The interface is deliberately minimal: identity + verification + a
 * contained-launch seam. The adapter's launch returns the child handle;
 * the process adapter's governance (ownership registration, durable
 * child identity, bounded output, deadline) applies to whatever handle
 * comes back.
 */
import type { ChildProcess } from 'node:child_process';
import type { PlatformCapabilityRecord } from '../access/policy.js';

/** The launch request a containment adapter fulfills. */
export interface ContainedLaunchRequest {
  /** The RESOLVED absolute executable path (the gate resolved it). */
  executable: string;
  args: readonly string[];
  /** Working directory (the gate verified it inside the workspace). */
  cwd: string;
  /** The minimal, credential-free environment (process.ts). */
  env: NodeJS.ProcessEnv;
}

/**
 * An OS-backed containment adapter. `verified` is a LIVE-VERIFIED fact
 * (never a construction-time claim); an unverified adapter is treated
 * as absent (fail closed).
 */
export interface ContainmentAdapter {
  /** Stable adapter identity (e.g. 'windows-appcontainer'). */
  readonly id: string;
  /** True only when the adapter's isolation is verified on this host. */
  readonly verified: boolean;
  /** Independent boundary claims this adapter itself verifies on this
   *  host (network restriction, write proof). Host probes still prove
   *  filesystem/process claims; a verified adapter may only assert
   *  claims no probe exists for. */
  readonly verifiedClaims?: Partial<
    Pick<PlatformCapabilityRecord, 'networkRestriction' | 'writeProof'>
  >;
  /** Human-readable isolation description (safe to show in the UI). */
  readonly description: string;
  /** Spawn the child INSIDE the containment (required for contained launches). */
  launch(request: ContainedLaunchRequest): ChildProcess;
}

/**
 * The verified containment adapter for a platform, or undefined.
 *
 * This milestone ships NO adapter: every platform returns undefined and
 * contained command execution stays disabled (fail closed). When F4.6
 * lands an adapter, it registers here and MUST carry a live
 * verification (an isolation probe exercised on the current host) —
 * `verified: true` without that proof is a contract violation.
 */
export function getContainmentAdapter(
  _platform: NodeJS.Platform = process.platform,
): ContainmentAdapter | undefined {
  // No OS-backed containment adapter is implemented or verified yet.
  // Contained mode fails closed until one lands with its live proof.
  return undefined;
}

// ---------------------------------------------------------------------------
// Suspended-start adapter (F4 review #3, P1 — Windows launch barrier)
// ---------------------------------------------------------------------------

/**
 * A SUSPENDED-START adapter: spawns a child that CANNOT EXECUTE until
 * released. This is the ownership-barrier primitive the launch gate
 * requires where the platform has no inherent suspended-spawn path.
 *
 * Why it exists (F4 review #3): on POSIX the pipe barrier holds the
 * wrapper blocked before exec until the durable child identity is
 * persisted — deterministic, no signal timing. Windows has NO
 * suspended-spawn primitive in Node: a direct spawn starts the command
 * BEFORE the identity is recorded, and restart reconciliation cannot
 * prevent that early execution. So Windows command launch is UNAVAILABLE
 * (fails closed) until a verified suspended-start adapter exists
 * (e.g. a CREATE_SUSPENDED-based launcher). `verified` is a live-verified
 * fact, never a construction-time claim.
 */
export interface SuspendedStartAdapter {
  /** Stable adapter identity (e.g. 'windows-create-suspended'). */
  readonly id: string;
  /** True only when the suspension is verified on this host. */
  readonly verified: boolean;
  /** Human-readable description (safe to show in the UI). */
  readonly description: string;
  /**
   * Spawn the child SUSPENDED (it must not execute anything before
   * `release()` is called). The returned handle feeds the same
   * governance as any other spawn (ownership, bounded output,
   * deadline).
   */
  launchSuspended(request: ContainedLaunchRequest): {
    child: ChildProcess;
    /** Let the suspended child run (called AFTER the durable identity persist). */
    release(): void;
  };
}

/**
 * The verified suspended-start adapter for a platform, or undefined.
 * This milestone ships NO adapter: Windows command launch fails closed
 * until one lands with a live proof of suspension.
 */
export function getSuspendedStartAdapter(
  _platform: NodeJS.Platform = process.platform,
): SuspendedStartAdapter | undefined {
  // No suspended-start adapter is implemented or verified yet.
  // Windows launch fails closed until one lands with its live proof.
  return undefined;
}
