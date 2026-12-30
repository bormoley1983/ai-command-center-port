import { execFileSync } from 'node:child_process';
import type { GitAdapter, GitPreview } from './service.js';

function git(args: string[], cwd: string): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    throw new Error('git command failed');
  } // never surface stderr/URLs (credentials)
}
export class GitCliAdapter implements GitAdapter {
  constructor(private readonly worktreePath: string) {}
  perform(p: GitPreview): void {
    if (p.kind === 'branch') {
      git(['checkout', '-b', p.targetBranch!, p.expectedTip!], this.worktreePath);
      return;
    }
    if (p.kind === 'commit') {
      // Only the reviewed staged set is committed; unrelated index entries stay untouched.
      git(
        ['commit', '--only', '--message', `S3 commit ${p.branch}`, '--', ...p.stagedPaths!],
        this.worktreePath,
      );
      return;
    }
    if (p.kind === 'push') {
      git(['push', p.remoteId!, `${p.sourceCommit!}:${p.destinationRef!}`], this.worktreePath);
      return;
    }
    throw new Error(`unsupported Git operation kind: ${p.kind}`);
  }
  observeRemoteTip(p: GitPreview): string | null {
    try {
      const out = git(['ls-remote', p.remoteId!, p.destinationRef!], this.worktreePath).trim();
      const match = out.match(/^(\S+)/);
      return match ? match[1] : null;
    } catch {
      return null;
    }
  }
}
