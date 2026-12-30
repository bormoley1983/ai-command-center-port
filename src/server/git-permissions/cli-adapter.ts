import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export function reviewedTreeDigest(entries: ReadonlyArray<readonly [string, string]>): string {
  return createHash('sha256')
    .update(
      [...entries]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([f, b]) => `${f} ${b}`)
        .join('\n'),
    )
    .digest('hex');
}
const createTreeDigest = reviewedTreeDigest;
import {
  hashRemoteUrl,
  type GitAdapter,
  type GitPreview,
  type RemoteObservation,
} from './service.js';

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
function preDispatch(message: string): Error {
  const e = new Error(message) as Error & { preDispatch?: boolean };
  e.preDispatch = true;
  return e;
}
function gitOk(args: string[], cwd: string): boolean {
  try {
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}
function normalizeTop(p: string): string {
  const n = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}
// Compare worktrees via git itself: Windows short-name (8.3) vs long-name
// paths for the same directory differ between Node and git output.
function verifyWorktree(adapterPath: string, approvedPath: string): void {
  const adapterTop = git(['rev-parse', '--show-toplevel'], adapterPath).trim();
  const approvedTop = git(['rev-parse', '--show-toplevel'], approvedPath).trim();
  if (normalizeTop(adapterTop) !== normalizeTop(approvedTop)) {
    throw preDispatch('worktree identity mismatch: adapter directory is not the approved worktree');
  }
}
export class GitCliAdapter implements GitAdapter {
  constructor(private readonly worktreePath: string) {}
  perform(p: GitPreview): void {
    verifyWorktree(this.worktreePath, p.worktreePath);
    if (p.kind === 'branch') {
      if (git(['rev-parse', '--abbrev-ref', 'HEAD'], this.worktreePath).trim() !== p.sourceBranch) {
        throw preDispatch('branch operation requires the approved source branch');
      }
      if (git(['rev-parse', 'HEAD'], this.worktreePath).trim() !== p.expectedTip) {
        throw preDispatch('branch source tip has moved since approval');
      }
      git(['checkout', '-b', p.targetBranch!, p.expectedTip!], this.worktreePath);
      return;
    }
    if (p.kind === 'commit') {
      if (git(['rev-parse', '--abbrev-ref', 'HEAD'], this.worktreePath).trim() !== p.branch) {
        throw preDispatch('commit operation requires the approved branch');
      }
      const m = /^(.+?) <([^<>]+)>$/.exec(p.authorSource!);
      if (!m) {
        throw new Error('authorSource must be "Name <email>"');
      }
      if (
        git(['config', 'user.name'], this.worktreePath).trim() !== m[1] ||
        git(['config', 'user.email'], this.worktreePath).trim() !== m[2]
      ) {
        throw preDispatch('commit author does not match the approved author');
      }
      // Enforce the approved snapshot: working tree must match the index for
      // the reviewed paths, and the index tree must equal reviewedTree.
      if (!gitOk(['diff', '--quiet', '--', ...p.stagedPaths!], this.worktreePath)) {
        throw preDispatch('reviewed staged snapshot changed after approval');
      }
      // reviewedTree is the tree hash of the commit that --only would
      // produce; compute it from the index blobs for the reviewed paths
      // over the current HEAD tree via a temporary index is overkill, so
      // verify per-path blob identity instead (index == working == HEAD).
      const indexBlobs = p.stagedPaths!.map(
        (f) => [f, git(['rev-parse', `:${f}`], this.worktreePath).trim()] as const,
      );
      const stagedTree = createTreeDigest(indexBlobs);
      if (stagedTree !== p.reviewedTree) {
        throw preDispatch('reviewed tree does not match the staged snapshot');
      }
      git(
        ['commit', '--only', '--message', `S3 commit ${p.branch}`, '--', ...p.stagedPaths!],
        this.worktreePath,
      );
      for (const [f, blob] of indexBlobs) {
        if (git(['rev-parse', `HEAD:${f}`], this.worktreePath).trim() !== blob) {
          throw preDispatch('resulting commit content differs from the reviewed snapshot');
        }
      }
      return;
    }
    if (p.kind === 'push') {
      const url = git(['remote', 'get-url', p.remoteId!], this.worktreePath).trim();
      if (p.remoteUrlHash && hashRemoteUrl(url) !== p.remoteUrlHash) {
        throw preDispatch('push destination URL differs from the approved remote');
      }
      const obs = this.observeRemoteTipState(p);
      if (obs.kind === 'unavailable') {
        throw preDispatch('remote tip unavailable; push refused');
      }
      if (p.expectedRemoteTip === 'absent') {
        if (obs.kind !== 'absent') {
          throw preDispatch('expected remote ref absent but present');
        }
      } else if (obs.kind !== 'present' || obs.tip !== p.expectedRemoteTip) {
        throw preDispatch('expected remote tip has moved since approval');
      }
      if (p.expectedRemoteTip !== 'absent') {
        if (
          !gitOk(
            ['merge-base', '--is-ancestor', p.expectedRemoteTip!, p.sourceCommit!],
            this.worktreePath,
          )
        ) {
          throw preDispatch('push is not a fast-forward from the expected tip');
        }
      }
      git(
        [
          'push',
          '--atomic',
          `--force-with-lease=${p.destinationRef!}:${p.expectedRemoteTip === 'absent' ? '' : p.expectedRemoteTip}`,
          p.remoteId!,
          `${p.sourceCommit!}:${p.destinationRef!}`,
        ],
        this.worktreePath,
      );
      return;
    }
    throw new Error(`unsupported Git operation kind: ${p.kind}`);
  }
  observeRemoteTipState(p: GitPreview): RemoteObservation {
    try {
      const out = git(['ls-remote', p.remoteId!, p.destinationRef!], this.worktreePath).trim();
      const match = out.match(/^(\S+)/);
      return match ? { kind: 'present', tip: match[1]! } : { kind: 'absent' };
    } catch {
      return { kind: 'unavailable' };
    }
  }
  observeRemoteTip(p: GitPreview): string | null {
    const obs = this.observeRemoteTipState(p);
    return obs.kind === 'present' ? obs.tip : null;
  }
}
