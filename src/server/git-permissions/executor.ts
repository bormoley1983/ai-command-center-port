import { GitCliAdapter } from './cli-adapter.js';
import {
  gitBinding,
  type GitAdapter,
  type GitPermissionService,
  type GitPreview,
} from './service.js';

/**
 * Production entry point: resolve the approved preview from server
 * state (never trust a caller-submitted preview), verify the submitted
 * snapshot matches it, and run the adapter against the stored
 * worktree.
 */
export function performGitOperation(
  service: GitPermissionService,
  submitted: GitPreview,
  approvalId: string,
): ReturnType<GitPermissionService['execute']> {
  const approved = service.approvedPreview(approvalId);
  if (!approved) {
    throw new Error('unknown approvalId; approve a server-side preview first');
  }
  if (gitBinding(submitted) !== gitBinding(approved)) {
    throw new Error('submitted preview does not match the approved snapshot');
  }
  return service.execute(approved, { approvalId }, new GitCliAdapter(approved.worktreePath));
}

/** Reconcile a held push using the worktree stored in the hold itself. */
export function reconcileHeldPush(
  service: GitPermissionService,
  binding: string,
): ReturnType<GitPermissionService['reconcilePushByObservation']> {
  const held = service.storedUncertain(binding);
  if (!held) {
    throw new Error('no uncertain push for binding');
  }
  const adapter: GitAdapter = new GitCliAdapter(held.worktreePath);
  return service.reconcilePushByObservation(binding, adapter, held.attemptId);
}
