import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  hashRemoteUrl,
  type GitAdapter,
  type GitPreview,
  type RemoteObservation,
} from './service.js';

/** Digest of a full tree: sorted `mode blob path` entries. */
export function reviewedTreeDigest(
  entries: ReadonlyArray<readonly [string, string, string]>,
): string {
  return createHash('sha256')
    .update(
      [...entries]
        .sort((a, b) => a[2].localeCompare(b[2]))
        .map(([mode, blob, f]) => `${mode} ${blob} ${f}`)
        .join('\n'),
    )
    .digest('hex');
}
/** Digest used for an expected tree object id (reviewedTree previews). */
export function treeObjectDigest(treeSha: string): string {
  return createHash('sha256').update(treeSha).digest('hex');
}

function git(args: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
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
function gitOk(args: string[], cwd: string, env?: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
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
/**
 * Resolve the SINGLE push endpoint for an alias. Rejects multiple pushurl
 * entries; returns the hash-checked URL, or throws preDispatch when the
 * alias has no push endpoint or its hash differs from the approval.
 */
function resolvePushUrl(worktreePath: string, remoteId: string, pushUrlHash: string): string {
  let pushUrls: string[] = [];
  try {
    pushUrls = git(['config', '--get-all', `remote.${remoteId}.pushurl`], worktreePath)
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean);
  } catch {
    pushUrls = []; // no pushurl entries: fall back to the push URL of the alias
  }
  if (pushUrls.length > 1) {
    throw preDispatch('remote has multiple push destinations; approval is ambiguous');
  }
  if (pushUrls.length === 1) {
    if (hashRemoteUrl(pushUrls[0]!) !== pushUrlHash) {
      throw preDispatch('push destination URL differs from the approved push endpoint');
    }
    return pushUrls[0]!;
  }
  const url = git(['remote', 'get-url', '--push', remoteId], worktreePath).trim();
  if (!url || hashRemoteUrl(url) !== pushUrlHash) {
    throw preDispatch('push destination URL differs from the approved push endpoint');
  }
  return url;
}
interface IndexEntry {
  mode: string;
  blob: string;
  path: string;
}
function readIndexEntry(worktreePath: string, path: string): IndexEntry | undefined {
  // NUL-delimited output + exact name comparison: pathspec globs such as
  // `a[1]` must never match a different staged file (`a1`).
  const raw = git(['ls-files', '-z', '-s', '--', path], worktreePath);
  for (const record of raw.split('\0')) {
    if (!record) {
      continue;
    }
    const m = /^(\S+) (\S+) \d+\t(.*)$/.exec(record);
    if (m?.[3] === path) {
      return { mode: m[1]!, blob: m[2]!, path: m[3] };
    }
  }
  return undefined;
}
export class GitCliAdapter implements GitAdapter {
  /** Set by the service before perform(): sidecar path for the publishing child pid. */
  publicationSidecarPath?: string;
  /** Durable attempt proof set by the service before perform(). */
  publicationProofPath?: string;
  /** Nonce matching the proof file's nonce. */
  publicationProofNonce?: string;
  constructor(private readonly worktreePath: string) {}
  /**
   * Push via a Node helper that spawns git, records the child pid to
   * the sidecar file immediately, and reports the exit code. The
   * service runs perform() synchronously, so polling child.exitCode
   * would block the event loop; the helper does the waiting instead,
   * and the sidecar lets reconciliation fence the publication by
   * child pid even after the server process dies mid-push.
   */
  private runPush(args: string[], cwd: string): void {
    if (!this.publicationSidecarPath) {
      git(args, cwd);
      return;
    }
    const sidecar = this.publicationSidecarPath;
    const proofPath = this.publicationProofPath ?? '';
    const proofNonce = this.publicationProofNonce ?? '';
    const helper = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      // With node -e, argv[0] is node and argv[1] is the first
      // argument after the script, so slice(1) yields [cwd, sidecar, proofPath, proofNonce, ...].
      const [cwd, sidecar, proofPath, proofNonce, ...gitArgs] = process.argv.slice(1);
      const writeAtomic = (target, value) => {
        const tmp = target + '.tmp-' + process.pid;
        fs.writeFileSync(tmp, String(value));
        fs.renameSync(tmp, target);
      };
      // Launch lock: held from before the first proof check until the
      // git pid is durably in the sidecar. Reconcile cancellation
      // takes the same lock, so launch and cancellation are mutually
      // exclusive for this attempt.
      const launchPath = proofPath.endsWith('.proof') ? proofPath.slice(0, -6) + '.launch' : '';
      const launchToken = process.pid + '-' + Date.now() + '-' + Math.random();
      const acquireLaunch = () => {
        if (!launchPath) return true;
        const tmp = launchPath + '.tmp-' + launchToken;
        try {
          fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, token: launchToken }));
          fs.linkSync(tmp, launchPath);
          return true;
        } catch { return false; } finally { try { fs.unlinkSync(tmp); } catch {} }
      };
      const releaseLaunch = () => {
        if (!launchPath) return;
        try {
          if (JSON.parse(fs.readFileSync(launchPath, 'utf8')).token === launchToken) {
            fs.unlinkSync(launchPath);
          }
        } catch {}
      };
      if (!acquireLaunch()) process.exit(1);
      const proofOk = () => {
        if (!proofPath) return true;
        try {
          const p = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
          return p.nonce === proofNonce && p.state === 'disclosed';
        } catch { return false; }
      };
      const markProof = (state) => {
        if (!proofPath) return;
        try {
          const p = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
          if (p.nonce === proofNonce) writeAtomic(proofPath, JSON.stringify({ ...p, state }));
        } catch {}
      };
      // Launch gate BEFORE publication: durable attempt ownership
      // must be disclosed and match our nonce, or git never starts.
      // The gate is re-checked immediately before spawn, so a
      // suspended helper cannot publish after its attempt was
      // cancelled or revoked.
      if (!proofOk()) { markProof('cancelled'); releaseLaunch(); process.exit(1); }
      // Durable handshake BEFORE publication: publish this helper's
      // pid first, atomically, so a reconciler sees a live owner even
      // if the server dies while the helper is starting. A failed
      // write aborts before git is spawned at all.
      try { writeAtomic(sidecar, String(process.pid)); } catch { markProof('cancelled'); releaseLaunch(); process.exit(1); }
      if (!proofOk()) { markProof('cancelled'); releaseLaunch(); process.exit(1); }
      let child;
      // Drain git output: stdio ignore prevents a verbose pre-push
      // hook or remote progress from blocking on a full pipe buffer.
      try { child = spawn('git', gitArgs, { cwd, stdio: ['ignore', 'ignore', 'ignore'] }); } catch { markProof('cancelled'); releaseLaunch(); process.exit(1); }
      let handoffFailed = false;
      if (child.pid !== undefined) {
        try {
          writeAtomic(sidecar, String(child.pid));
          releaseLaunch();
        } catch {
          // Git pid not durably recorded: kill git and wait for its
          // termination before releasing the launch lock, so no
          // unaccounted publisher survives the helper.
          handoffFailed = true;
          child.kill('SIGKILL');
        }
      } else {
        releaseLaunch();
      }
      if (handoffFailed) {
        child.once('exit', () => { try { writeAtomic(sidecar + '.status', '-3'); } catch {} markProof('cancelled'); releaseLaunch(); process.exit(1); });
      } else {
        child.on('exit', (code) => { try { writeAtomic(sidecar + '.status', String(code ?? -1)); } catch {} markProof(code === 0 ? 'finished' : 'cancelled'); process.exit(code ?? 1); });
      }
      child.on('error', () => { try { writeAtomic(sidecar + '.status', '-2'); } catch {} markProof('cancelled'); releaseLaunch(); process.exit(1); });
    `;
    try {
      execFileSync(process.execPath, ['-e', helper, cwd, sidecar, proofPath, proofNonce, ...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      // Status file (if any) carries the child's exit code.
    }
    let status = '-1';
    try {
      status = readFileSync(`${sidecar}.status`, 'utf8').trim();
    } catch {
      /* no status recorded: treat as failure */
    }
    if (status !== '0') {
      throw new Error(`git push failed (${status})`);
    }
  }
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
      if (git(['rev-parse', 'HEAD'], this.worktreePath).trim() !== p.parentCommit) {
        throw preDispatch('commit parent has moved since approval');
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
      const entries: IndexEntry[] = [];
      for (const f of p.stagedPaths!) {
        if (f.startsWith(':(')) {
          throw preDispatch(`reviewed path ${f} uses pathspec magic`);
        }
        const entry = readIndexEntry(this.worktreePath, f);
        if (!entry) {
          throw preDispatch(`reviewed path ${f} is not staged`);
        }
        entries.push(entry);
        // Working tree must match the index for the reviewed path (literal).
        // Exact working-tree check by content hash, not by pathspec glob.
        if (git(['hash-object', '--', f], this.worktreePath).trim() !== entry.blob) {
          throw preDispatch('reviewed staged snapshot changed after approval');
        }
      }
      // Build the exact reviewed tree in a temporary index from the approved
      // parent tree plus the staged entries; compare digest before any move.
      const tmp = mkdtempSync(join(tmpdir(), 'git-s3-'));
      try {
        const env = { GIT_INDEX_FILE: join(tmp, 'index') };
        git(['read-tree', `${p.parentCommit}^{tree}`], this.worktreePath, env);
        for (const e of entries) {
          git(
            ['update-index', '--add', '--cacheinfo', `${e.mode},${e.blob},${e.path}`],
            this.worktreePath,
            env,
          );
        }
        const built = git(['write-tree'], this.worktreePath, env).trim();
        // reviewedTree is the digest of the full resulting tree object id.
        if (treeObjectDigest(built) !== p.reviewedTree) {
          throw preDispatch('reviewed tree does not match the staged snapshot');
        }
        const newCommit = git(
          ['commit-tree', built, '-p', p.parentCommit!, '-m', `S3 commit ${p.branch}`],
          this.worktreePath,
        ).trim();
        // Conditionally advance the branch only if HEAD is still the parent.
        if (
          !gitOk(
            ['update-ref', `refs/heads/${p.branch}`, newCommit, p.parentCommit!],
            this.worktreePath,
          )
        ) {
          throw preDispatch('branch moved while committing');
        }
        if (git(['rev-parse', 'HEAD'], this.worktreePath).trim() !== newCommit) {
          throw preDispatch('resulting commit differs from the reviewed snapshot');
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      return;
    }
    if (p.kind === 'push') {
      if (!p.pushUrlHash) {
        throw preDispatch('push requires an approved pushUrlHash');
      }
      const url = resolvePushUrl(this.worktreePath, p.remoteId!, p.pushUrlHash);
      const obs = this.observeRemoteTipState({ ...p, remoteUrl: url });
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
      this.runPush(
        [
          'push',
          '--atomic',
          `--force-with-lease=${p.destinationRef!}:${p.expectedRemoteTip === 'absent' ? '' : p.expectedRemoteTip}`,
          url,
          `${p.sourceCommit!}:${p.destinationRef!}`,
        ],
        this.worktreePath,
      );
      return;
    }
    throw new Error(`unsupported Git operation kind: ${p.kind}`);
  }
  observeRemoteTipState(p: GitPreview & { remoteUrl?: string }): RemoteObservation {
    try {
      const url = p.remoteUrl ?? resolvePushUrl(this.worktreePath, p.remoteId!, p.pushUrlHash!);
      const out = git(['ls-remote', url, p.destinationRef!], this.worktreePath).trim();
      const match = out.match(/^(\S+)/);
      return match ? { kind: 'present', tip: match[1]! } : { kind: 'absent' };
    } catch {
      // Unresolvable endpoint (hash mismatch, missing remote) is unavailable:
      // the hold stays and no caller-supplied tip can release it.
      return { kind: 'unavailable' };
    }
  }
  observeRemoteTip(p: GitPreview): string | null {
    const obs = this.observeRemoteTipState(p);
    return obs.kind === 'present' ? obs.tip : null;
  }
}
