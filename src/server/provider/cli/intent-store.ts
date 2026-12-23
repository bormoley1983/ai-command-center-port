/**
 * Durable operation-intent store (M1-1a.3). Intent is persisted
 * BEFORE a managed launch so a crash leaves a recoverable record
 * rather than an unexplained child. Intents move
 * intent → running → terminal/stopped, or → uncertain when the
 * outcome is unknown; uncertain intents must be reconciled before
 * any retry, so an ambiguous effect is never replayed blindly.
 *
 * Stored in node:sqlite at `<path>.db` (a JSON snapshot at `<path>`
 * is imported unchanged and idempotently, as with the approval
 * store). Intent records contain request metadata only — never
 * provider output or credentials.
 */

import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { CliStartRequest } from './adapter.js';

export type IntentState = 'intent' | 'running' | 'terminal' | 'stopped' | 'uncertain';

export interface OperationIntent {
  invocationId: string;
  sessionId: string;
  runId: string;
  runRevision: string;
  role: string;
  profile: CliStartRequest['profile'];
  allowedReads: string[];
  state: IntentState;
  /** Launch attempt number; incremented when a reconciled uncertain row is superseded. */
  attempt: number;
  /** Owning store instance; transitions are only allowed by the owner. Undefined for predecessor rows. */
  ownerId?: string;
  /** Set once an uncertain outcome has been reconciled by an operator. */
  reconciled?: boolean;
  /** Durable owned child pid (managed ownership evidence for reconciliation). */
  pid?: number;
  /** Owned-tree PIDs snapshotted at cancel time (stop proof for descendants). */
  descendantPids?: number[];
  /** Root process creation time from the snapshot (identity binding for the tree). */
  rootCreationDate?: string;
  createdAt: number;
  updatedAt: number;
}

interface IntentSnapshot {
  intents: OperationIntent[];
  /** Next host sequence per invocation, persisted so retries keep continuity. */
  hostSeq?: Record<string, number>;
}

function isSqliteBytes(head: Buffer): boolean {
  return head.subarray(0, 15).toString('ascii') === 'SQLite format 3';
}

function readHead(path: string): Buffer {
  const head = Buffer.alloc(16);
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return head;
  }
  try {
    readSync(fd, head, 0, 16, 0);
  } catch {
    // Directory or unreadable: treat as non-SQLite so open fails closed.
  } finally {
    closeSync(fd);
  }
  return head;
}

export class FileCliIntentStore {
  /** Unique per store instance: ownership gates transitions and recovery. */
  readonly ownerId = randomUUID();
  private readonly ownerAlive?: (ownerId: string) => boolean;
  private readonly db: DatabaseSync;
  private readonly path: string;
  private readonly dbTarget: string;

  constructor(path: string, options: { ownerAlive?: (ownerId: string) => boolean } = {}) {
    this.ownerAlive = options.ownerAlive;
    this.path = path;
    let target = `${path}.db`;
    if (!existsSync(target) && existsSync(path) && isSqliteBytes(readHead(path))) {
      target = path;
    }
    mkdirSync(dirname(target), { recursive: true });
    this.dbTarget = target;
    this.db = new DatabaseSync(target);
    this.db.exec('PRAGMA busy_timeout = 200');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS intent_snapshot ' +
        '(id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
    );
    this.importJsonIfPresent();
  }

  private importJsonIfPresent(): void {
    if (!existsSync(this.path) || this.dbTarget === this.path) {
      return;
    }
    if (isSqliteBytes(readHead(this.path))) {
      return;
    }
    let parsed: IntentSnapshot;
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8')) as IntentSnapshot;
    } catch {
      return;
    }
    if (!Array.isArray(parsed.intents)) {
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.readSnapshot();
      const seen = new Set(current.map((i) => i.invocationId));
      const merged = [...current, ...parsed.intents.filter((i) => !seen.has(i.invocationId))];
      if (merged.length !== current.length) {
        this.writeSnapshot(merged);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  nextHostSeq(invocationId: string): number {
    return (this.readSnapshotRaw().hostSeq?.[invocationId] ?? 0) + 1;
  }

  advanceHostSeq(invocationId: string, next: number): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const snap = this.readSnapshotRaw();
      snap.hostSeq = { ...(snap.hostSeq ?? {}), [invocationId]: next };
      this.writeSnapshotRaw(snap);
      this.db.exec('COMMIT');
    } catch (err) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK');
      }
      throw err;
    }
  }

  private readSnapshotRaw(): IntentSnapshot {
    const row = this.db.prepare('SELECT data FROM intent_snapshot WHERE id = 1').get() as
      { data: string } | undefined;
    if (!row) {
      return { intents: [] };
    }
    return JSON.parse(row.data) as IntentSnapshot;
  }

  private readSnapshot(): OperationIntent[] {
    return this.readSnapshotRaw().intents;
  }

  private writeSnapshotRaw(snap: IntentSnapshot): void {
    this.db
      .prepare('INSERT OR REPLACE INTO intent_snapshot (id, data) VALUES (1, ?)')
      .run(JSON.stringify(snap));
  }

  private writeSnapshot(intents: OperationIntent[]): void {
    this.writeSnapshotRaw({ ...this.readSnapshotRaw(), intents });
  }

  load(): OperationIntent[] {
    return this.readSnapshot();
  }

  /** Persist intent before launch. Throws on duplicate unreconciled ids. */
  recordIntent(request: CliStartRequest): OperationIntent {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const intents = this.readSnapshot();
      const existing = intents.find((i) => i.invocationId === request.invocationId);
      // An uncertain row may only be superseded after explicit
      // reconciliation — enforced here, in the transaction, so a
      // fresh adapter cannot bypass the guard.
      if (existing && (existing.state !== 'uncertain' || !existing.reconciled)) {
        throw new Error(`Intent ${request.invocationId} already recorded (${existing.state})`);
      }
      const intent: OperationIntent = {
        ownerId: this.ownerId,
        attempt: (existing?.attempt ?? 0) + 1,
        invocationId: request.invocationId,
        sessionId: request.sessionId,
        runId: request.runId,
        runRevision: request.runRevision,
        role: request.role,
        profile: request.profile,
        allowedReads: [...request.allowedReads],
        state: 'intent',
        createdAt: now,
        updatedAt: now,
      };
      this.writeSnapshot([
        ...intents.filter((i) => i.invocationId !== request.invocationId),
        intent,
      ]);
      this.db.exec('COMMIT');
      return structuredClone(intent);
    } catch (err) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK');
      }
      throw err;
    }
  }

  private transition(
    invocationId: string,
    state: IntentState,
    attempt?: number,
  ): OperationIntent | undefined {
    const allowed: Record<IntentState, IntentState[]> = {
      intent: [],
      running: ['intent'],
      terminal: ['running'],
      stopped: ['running'],
      uncertain: ['running'],
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const intents = this.readSnapshot();
      const idx = intents.findIndex((i) => i.invocationId === invocationId);
      // Ownership + attempt guard: only the owning store may move its
      // own attempt's row; other adapters' transitions are ignored.
      if (
        idx === -1 ||
        intents[idx]!.ownerId !== this.ownerId ||
        (attempt !== undefined && intents[idx]!.attempt !== attempt) ||
        !allowed[state].includes(intents[idx]!.state)
      ) {
        this.db.exec('COMMIT');
        return undefined;
      }
      const updated = { ...intents[idx]!, state, updatedAt: Date.now() };
      intents[idx] = updated;
      this.writeSnapshot(intents);
      this.db.exec('COMMIT');
      return structuredClone(updated);
    } catch (err) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK');
      }
      throw err;
    }
  }

  markRunning(invocationId: string, attempt?: number): OperationIntent | undefined {
    return this.transition(invocationId, 'running', attempt);
  }
  markTerminal(invocationId: string, attempt?: number): OperationIntent | undefined {
    return this.transition(invocationId, 'terminal', attempt);
  }
  markStopped(invocationId: string, attempt?: number): OperationIntent | undefined {
    return this.transition(invocationId, 'stopped', attempt);
  }
  markUncertain(invocationId: string, attempt?: number): OperationIntent | undefined {
    return this.transition(invocationId, 'uncertain', attempt);
  }

  /** Latest stored row for an invocation, if any (read-only lookup). */
  find(invocationId: string): OperationIntent | undefined {
    return this.readSnapshot().find((i) => i.invocationId === invocationId);
  }

  /** The stored row for one specific attempt (read-only lookup). */
  findByAttempt(invocationId: string, attempt: number): OperationIntent | undefined {
    return this.readSnapshot().find(
      (i) => i.invocationId === invocationId && i.attempt === attempt,
    );
  }

  /** Durably record the owned child pid for a running attempt (owner + attempt gated). */
  recordPid(invocationId: string, attempt: number, pid: number): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const intents = this.readSnapshot();
      const idx = intents.findIndex((i) => i.invocationId === invocationId);
      if (
        idx === -1 ||
        intents[idx]!.ownerId !== this.ownerId ||
        intents[idx]!.attempt !== attempt ||
        intents[idx]!.state !== 'running'
      ) {
        this.db.exec('COMMIT');
        return false;
      }
      intents[idx] = { ...intents[idx]!, pid, updatedAt: Date.now() };
      this.writeSnapshot(intents);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK');
      }
      throw err;
    }
  }

  /** Durably record the owned-tree PID snapshot for a running attempt. */
  recordDescendants(
    invocationId: string,
    attempt: number,
    pids: number[],
    rootCreationDate?: string,
  ): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const intents = this.readSnapshot();
      const idx = intents.findIndex((i) => i.invocationId === invocationId);
      if (
        idx === -1 ||
        intents[idx]!.ownerId !== this.ownerId ||
        intents[idx]!.attempt !== attempt ||
        (intents[idx]!.state !== 'running' && intents[idx]!.state !== 'uncertain')
      ) {
        this.db.exec('COMMIT');
        return false;
      }
      intents[idx] = {
        ...intents[idx]!,
        descendantPids: [...pids],
        ...(rootCreationDate ? { rootCreationDate } : {}),
        updatedAt: Date.now(),
      };
      this.writeSnapshot(intents);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK');
      }
      throw err;
    }
  }

  /** Mark an uncertain intent reconciled so a retry may be attempted. When attempt is given, only that attempt qualifies. */
  reconcile(invocationId: string, attempt?: number): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const intents = this.readSnapshot();
      const idx = intents.findIndex(
        (i) => i.invocationId === invocationId && (attempt === undefined || i.attempt === attempt),
      );
      if (idx === -1 || intents[idx]!.state !== 'uncertain') {
        this.db.exec('COMMIT');
        return false;
      }
      intents[idx] = { ...intents[idx]!, reconciled: true, updatedAt: Date.now() };
      this.writeSnapshot(intents);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK');
      }
      throw err;
    }
  }

  /** Intents whose outcome is uncertain and not yet reconciled. */
  listUnreconciledUncertain(): OperationIntent[] {
    return this.readSnapshot().filter((i) => i.state === 'uncertain' && !i.reconciled);
  }

  /**
   * Classify abandoned intents left by a crashed process: any row
   * still in `intent`/`running` belongs to a dead owner, so its
   * outcome is unknown — mark it uncertain (never terminal) and
   * leave it unreconciled until the outcome is established.
   */
  recoverAbandoned(deadOwnerId: string, deadProof?: 'verified-dead'): OperationIntent[] {
    if (deadProof !== 'verified-dead') {
      throw new Error('Recovery requires verified evidence that the owner is dead');
    }
    if (deadOwnerId !== 'legacy') {
      if (!this.ownerAlive) {
        throw new Error('Recovery requires authoritative liveness evidence');
      }
      if (this.ownerAlive(deadOwnerId)) {
        throw new Error(`Refusing to recover: owner ${deadOwnerId} is still alive`);
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const intents = this.readSnapshot();
      const recovered: OperationIntent[] = [];
      const next = intents.map((i) => {
        // Only rows of the explicitly named (dead) owner are
        // classified; rows of live owners are never assumed dead.
        if (
          (i.ownerId === deadOwnerId || (deadOwnerId === 'legacy' && i.ownerId === undefined)) &&
          (i.state === 'intent' || i.state === 'running') &&
          !i.reconciled
        ) {
          const updated = { ...i, state: 'uncertain' as const, updatedAt: Date.now() };
          recovered.push(structuredClone(updated));
          return updated;
        }
        return i;
      });
      if (recovered.length > 0) {
        this.writeSnapshot(next);
      }
      this.db.exec('COMMIT');
      return recovered;
    } catch (err) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK');
      }
      throw err;
    }
  }

  isCurrentAttempt(invocationId: string, attempt: number, ownerId: string): boolean {
    const row = this.readSnapshot().find((i) => i.invocationId === invocationId);
    return row?.attempt === attempt && row.ownerId === ownerId && row.state === 'running';
  }

  /** Test/fixture helper: simulate a predecessor row written before ownership existed. */
  markOwnerless(invocationId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const intents = this.readSnapshot();
      this.writeSnapshot(
        intents.map((i) =>
          i.invocationId === invocationId ? ({ ...i, ownerId: undefined } as OperationIntent) : i,
        ),
      );
      this.db.exec('COMMIT');
    } catch (err) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK');
      }
      throw err;
    }
  }

  private lockDb: DatabaseSync | undefined;
  private activeRelease: (() => void) | undefined;

  /** Canonical SQLite target (resolves legacy JSON paths and FS aliases). */
  canonicalTarget(): string {
    try {
      return realpathSync.native(this.dbTarget);
    } catch {
      return resolve(this.dbTarget);
    }
  }

  /**
   * Database-backed publication fence: holds a BEGIN IMMEDIATE
   * transaction on a second connection to the intent database until
   * the returned release runs. Any ownership transition from another
   * connection (or process) fails with SQLITE_BUSY while held, so a
   * decision cannot race a durable stop/recovery at the commit
   * boundary. Transitions on this same connection are excluded by
   * the commit-time recheck in the approval ledger.
   */
  beginPublication(): () => void {
    if (!this.lockDb) {
      this.lockDb = new DatabaseSync(this.dbTarget);
      this.lockDb.exec('PRAGMA busy_timeout = 0');
    }
    this.lockDb.exec('BEGIN IMMEDIATE');
    const release = (): void => {
      if (this.activeRelease !== release || !this.lockDb) {
        return; // Stale, repeated, or post-close callback: no-op.
      }
      this.activeRelease = undefined;
      this.lockDb.exec('COMMIT');
    };
    this.activeRelease = release;
    return release;
  }

  close(): void {
    if (this.activeRelease) {
      try {
        this.activeRelease();
      } catch {
        // Fence already ended; still close the connection below.
      }
    }
    this.lockDb?.close();
    this.lockDb = undefined;
    this.db.close();
  }
}
