import { GitCliAdapter } from './cli-adapter.js';
import type { ExecutionOutcome, GitPermissionService, GitPreview } from './service.js';

/**
 * Production entry point for authorized Git operations: the service
 * selects the adapter bound to the previewed worktree and enforces
 * approval, policy, snapshot and push verification before dispatch.
 */
export function performGitOperation(
  service: GitPermissionService,
  preview: GitPreview,
  approvalId: string,
): ExecutionOutcome {
  return service.execute(preview, { approvalId }, new GitCliAdapter(preview.worktreePath));
}
