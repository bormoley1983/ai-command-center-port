/**
 * F1 host CLI coverage tests (tests/integration/host-auth-io.test.ts).
 *
 * Complements host-auth.test.ts (injected-I/O contract) by covering the
 * production wiring that file deliberately avoids:
 *
 * - readHiddenLine's raw-mode loop against a fake TTY stdin (Enter/CR/LF
 *   submit, Backspace/DEL editing, control-byte filtering, Ctrl+C abort,
 *   multi-byte UTF-8 split across chunks).
 * - readVisibleLine against a piped stream (trim + readline close).
 * - resolveDeps defaults: write/writeError to the real process streams,
 *   readLine via readline, readHidden via the TTY reader, calibrate via
 *   real host measurement, dbPath via the configured service database.
 * - main() dispatch for setup and reset (injected deps, temp database).
 * - Non-AuthError propagation: a dropped credentials table makes the
 *   store throw a raw SQLite error, which must escape (never be rewritten
 *   into a user-correctable message).
 * - The direct-run guard: isDirectRun() under the runner / with a faked
 *   argv[1], and startDirectRun()'s fulfilled and rejected handlers.
 *
 * The fake TTY queues one byte batch per resume(); readHiddenLine attaches
 * its 'data' listener synchronously after resume(), so flushing on
 * setImmediate delivers bytes to the right listener without sleeps.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isDirectRun,
  main,
  readHiddenLine,
  readVisibleLine,
  runAccountSetup,
  runPasswordReset,
  startDirectRun,
  type HostAuthDeps,
} from '../../src/server/cli/host-auth.js';
import { config } from '../../src/server/config.js';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { getAccount, loadCredentialByUsername } from '../../src/server/auth/account-store.js';
import {
  CALIBRATION_LADDER,
  SCRYPT_P,
  SCRYPT_R,
  type ScryptParams,
} from '../../src/server/auth/credentials.js';

const FLOOR_PARAMS: ScryptParams = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
// Test-only placeholder values: they only need to satisfy the >=8-char
// policy and stay self-consistent (no credential-keyword names here —
// see credentials.ts for the redaction-hazard note).
const ENTRY_VALUE = 'e2e-entry-value';
const OTHER_VALUE = 'e2e-other-value-9';

let dir: string;
let dbPath: string;
const realStdin = process.stdin;
const realStdout = process.stdout;
const realArgv = [...process.argv];
const realExitCode = process.exitCode;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acc-hostauth-io-'));
  dbPath = join(dir, 'test.db');
});

afterEach(() => {
  setStdin(realStdin);
  setStdout(realStdout);
  process.argv = [...realArgv];
  process.exitCode = realExitCode;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function setStdin(value: unknown): void {
  Object.defineProperty(process, 'stdin', { value, configurable: true, writable: true });
}

function setStdout(value: unknown): void {
  Object.defineProperty(process, 'stdout', { value, configurable: true, writable: true });
}

/** A sink stdout: collects everything written (prompts, defaults, usage). */
class CollectingSink extends Writable {
  readonly chunks: string[] = [];

  override _write(
    chunk: unknown,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(String(chunk));
    callback();
  }
}

/**
 * Fake TTY stdin: isTTY true, setRawMode/resume/pause bookkeeping, and a
 * queue of byte batches — one batch is emitted per resume(), on
 * setImmediate (after readHiddenLine attached its 'data' listener).
 */
class MockTTY extends EventEmitter {
  readonly isTTY = true;
  rawMode = false;
  paused = 0;
  private readonly batches: number[][] = [];

  queue(bytes: number[]): this {
    this.batches.push(bytes);
    return this;
  }

  setRawMode(value: boolean): this {
    this.rawMode = value;
    return this;
  }

  resume(): this {
    setImmediate((): void => {
      const batch = this.batches.shift();
      if (batch !== undefined) {
        this.emit('data', Buffer.from(batch));
      }
    });
    return this;
  }

  pause(): this {
    this.paused += 1;
    return this;
  }
}

function lineBytes(text: string): number[] {
  return [...Buffer.from(text, 'utf8'), 13];
}

function makeDeps(overrides: Partial<HostAuthDeps> = {}): HostAuthDeps {
  return {
    dbPath,
    readLine: async (): Promise<string> => 'owner',
    readHidden: async (): Promise<string> => ENTRY_VALUE,
    calibrate: async (): Promise<ScryptParams> => FLOOR_PARAMS,
    write: (): void => {},
    writeError: (): void => {},
    ...overrides,
  };
}

function withDb<T>(fn: (app: AppDatabase) => T): T {
  const app = openDatabase({ path: dbPath });
  try {
    return fn(app);
  } finally {
    app.close();
  }
}

describe('readHiddenLine (fake TTY)', () => {
  it('collects printable bytes, submits on Enter and restores the terminal', async () => {
    const tty = new MockTTY().queue(lineBytes(ENTRY_VALUE));
    const sink = new CollectingSink();
    setStdin(tty);
    setStdout(sink);

    const value = await readHiddenLine('New entry (hidden input): ');

    expect(value).toBe(ENTRY_VALUE);
    expect(tty.rawMode).toBe(false);
    expect(tty.paused).toBe(1);
    expect(tty.listenerCount('data')).toBe(0);
    expect(sink.chunks.join('')).toContain('New entry (hidden input): ');
  });

  it('submits on LF as well as CR and drops bytes after the terminator', async () => {
    const tty = new MockTTY().queue([...Buffer.from('abc', 'utf8'), 10, 255]);
    setStdin(tty);
    setStdout(new CollectingSink());
    await expect(readHiddenLine('prompt: ')).resolves.toBe('abc');
  });

  it('edits with Backspace (127) and DEL (8)', async () => {
    const tty = new MockTTY().queue([97, 98, 127, 99, 8, 100, 13]);
    setStdin(tty);
    setStdout(new CollectingSink());
    await expect(readHiddenLine('prompt: ')).resolves.toBe('ad');
  });

  it('ignores control bytes below 32', async () => {
    const tty = new MockTTY().queue([9, 0, 27, 31, 97, 98, 13]);
    setStdin(tty);
    setStdout(new CollectingSink());
    await expect(readHiddenLine('prompt: ')).resolves.toBe('ab');
  });

  it('aborts with exit code 130 on Ctrl+C', async () => {
    const tty = new MockTTY().queue([3]);
    const sink = new CollectingSink();
    setStdin(tty);
    setStdout(sink);
    const exitCodes: Array<number | undefined> = [];
    const exitImpl = ((code?: number): never => {
      exitCodes.push(code);
      return undefined as never;
    }) as unknown as typeof process.exit;
    vi.spyOn(process, 'exit').mockImplementation(exitImpl);

    // Ctrl+C never resolves the promise; fire-and-forget on purpose.
    void readHiddenLine('prompt: ');
    await vi.waitFor(() => expect(exitCodes).toEqual([130]));

    expect(tty.rawMode).toBe(false);
    expect(tty.paused).toBe(1);
    expect(tty.listenerCount('data')).toBe(0);
    expect(sink.chunks.join('')).toContain('\n');
  });

  it('decodes multi-byte UTF-8 split across chunks', async () => {
    const tty = new MockTTY();
    setStdin(tty);
    setStdout(new CollectingSink());
    // The listener is attached synchronously inside readHiddenLine, so
    // the two chunks of one multi-byte character can be driven directly.
    const pending = readHiddenLine('prompt: ');
    tty.emit('data', Buffer.from([0xc3]));
    tty.emit('data', Buffer.from([0xa9, 13]));
    await expect(pending).resolves.toBe('\u00e9');
  });
});

describe('readVisibleLine', () => {
  it('reads one line from stdin and trims it', async () => {
    setStdin(Readable.from(['  owner  \n']));
    setStdout(new CollectingSink());
    await expect(readVisibleLine('Local account username: ')).resolves.toBe('owner');
  });

  it('resolves an empty line to the empty string', async () => {
    setStdin(Readable.from(['\n']));
    setStdout(new CollectingSink());
    await expect(readVisibleLine('Local account username: ')).resolves.toBe('');
  });
});

describe('resolveDeps defaults', () => {
  it('writes success to stdout and failures to stderr when omitted', async () => {
    const sinkOut = new CollectingSink();
    setStdout(sinkOut);
    // stderr is not swapped: spy on it so the default writeError lands
    // in the collector instead of the test output.
    const errChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string): boolean => {
      errChunks.push(chunk);
      return true;
    }) as typeof process.stderr.write);

    const success = await runAccountSetup(makeDeps({ write: undefined, writeError: undefined }));
    expect(success).toBe(0);
    expect(sinkOut.chunks.join('')).toMatch(/created/i);

    const failure = await runAccountSetup(
      makeDeps({
        write: undefined,
        writeError: undefined,
        readLine: async (): Promise<string> => '   ',
      }),
    );
    expect(failure).toBe(1);
    expect(errChunks.join('')).toMatch(/empty/i);
  });

  it('reads the username through the real readline reader when readLine is omitted', async () => {
    setStdin(Readable.from(['owner\n']));
    setStdout(new CollectingSink());
    const code = await runAccountSetup(makeDeps({ readLine: undefined }));
    expect(code).toBe(0);
    withDb((app) => {
      expect(getAccount(app)!.username).toBe('owner');
    });
  });

  it('reads hidden input through the real TTY reader when readHidden is omitted', async () => {
    const tty = new MockTTY().queue(lineBytes(ENTRY_VALUE)).queue(lineBytes(ENTRY_VALUE));
    setStdin(tty);
    setStdout(new CollectingSink());
    const code = await runAccountSetup(makeDeps({ readHidden: undefined }));
    expect(code).toBe(0);
    withDb((app) => {
      const cred = loadCredentialByUsername(app, 'owner');
      expect(cred).toBeDefined();
      expect(cred!.n).toBe(FLOOR_PARAMS.n);
    });
  });

  it('calibrates on the host when calibrate is omitted', async () => {
    // The only test that pays for real calibration (ladder walk + hash);
    // everything else injects the floor parameters.
    const code = await runAccountSetup(makeDeps({ calibrate: undefined }));
    expect(code).toBe(0);
    withDb((app) => {
      const cred = loadCredentialByUsername(app, 'owner')!;
      expect(CALIBRATION_LADDER).toContain(cred.n);
      expect(cred.r).toBe(SCRYPT_R);
      expect(cred.p).toBe(SCRYPT_P);
    });
  });

  it('uses the configured database path when dbPath is omitted', async () => {
    const configured = config.dbPath;
    config.dbPath = dbPath;
    try {
      const code = await runAccountSetup(makeDeps({ dbPath: undefined }));
      expect(code).toBe(0);
      withDb((app) => {
        expect(getAccount(app)!.username).toBe('owner');
      });
    } finally {
      config.dbPath = configured;
    }
  });
});

describe('main dispatcher', () => {
  it('routes setup and reset to the command cores', async () => {
    const setup = await main(['node', 'host-auth.ts', 'setup'], makeDeps());
    expect(setup).toBe(0);

    const reset = await main(
      ['node', 'host-auth.ts', 'reset'],
      makeDeps({ readHidden: async (): Promise<string> => OTHER_VALUE }),
    );
    expect(reset).toBe(0);
    withDb((app) => {
      expect(loadCredentialByUsername(app, 'owner')!.generation).toBe(2);
    });
  });

  it('reports the usage error for an unknown command', async () => {
    const chunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string): boolean => {
      chunks.push(chunk);
      return true;
    }) as typeof process.stderr.write);
    expect(await main(['node', 'host-auth.ts', 'bogus'])).toBe(2);
    expect(chunks.join('')).toMatch(/Usage: host-auth <setup\|reset>/);
  });
});

describe('non-AuthError propagation', () => {
  it('lets a raw SQLite failure escape setup instead of rewriting it', async () => {
    // Build the schema, then drop the credentials table: migrations are
    // version-tracked, so the command's idempotent run will NOT recreate
    // it. createAccount then passes the single-account count (no account
    // yet) and fails on the credentials INSERT with a raw SQLite error
    // that must propagate (server fault, not a user-correctable message).
    const app = openDatabase({ path: dbPath });
    try {
      runMigrations(app, allMigrations);
      app.exec('DROP TABLE credentials');
    } finally {
      app.close();
    }
    await expect(runAccountSetup(makeDeps())).rejects.toThrow(/no such table/i);
    // The rolled-back transaction left no account behind.
    withDb((verifier) => {
      expect(getAccount(verifier)).toBeUndefined();
    });
  });

  it('lets a raw SQLite failure escape reset instead of rewriting it', async () => {
    await runAccountSetup(makeDeps());
    withDb((app) => {
      app.exec('DROP TABLE credentials');
    });
    await expect(runPasswordReset(makeDeps())).rejects.toThrow(/no such table/i);
  });
});

describe('direct-run guard', () => {
  const modulePath = fileURLToPath(new URL('../../src/server/cli/host-auth.ts', import.meta.url));

  it('is false under the test runner', () => {
    expect(isDirectRun()).toBe(false);
  });

  it('is true when argv[1] points at this module', () => {
    process.argv[1] = modulePath;
    expect(isDirectRun()).toBe(true);
  });

  it('is false for another module or a missing argv[1]', () => {
    process.argv[1] = fileURLToPath(new URL('../../src/server/config.ts', import.meta.url));
    expect(isDirectRun()).toBe(false);
    delete process.argv[1];
    expect(isDirectRun()).toBe(false);
  });

  it('records the command exit code on success (fulfilled handler)', async () => {
    process.argv = [process.execPath, 'host-auth.ts', 'bogus'];
    const sinkErr = new CollectingSink();
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string): boolean => {
      sinkErr.chunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    startDirectRun();
    await vi.waitFor(() => expect(process.exitCode).toBe(2));
    expect(sinkErr.chunks.join('')).toMatch(/Usage: host-auth/);
  });

  it('reports the failure and exits 1 when the command rejects', async () => {
    // openDatabase fails before the transaction when the database path
    // sits under a regular file (mkdir hits ENOTDIR) — a raw non-Auth
    // error that propagates out of main().
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, '');
    const configured = config.dbPath;
    config.dbPath = join(blocker, 'nested', 'service.db');
    process.argv = [process.execPath, 'host-auth.ts', 'setup'];
    const errChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string): boolean => {
      errChunks.push(chunk);
      return true;
    }) as typeof process.stderr.write);

    try {
      startDirectRun();
      await vi.waitFor(() => expect(process.exitCode).toBe(1));
      expect(errChunks.join('')).toMatch(/ENOTDIR|database initialization failed/);
    } finally {
      config.dbPath = configured;
    }
  });
});
