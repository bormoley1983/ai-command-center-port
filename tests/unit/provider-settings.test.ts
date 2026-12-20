/**
 * F3.1 provider settings unit tests.
 *
 * Coverage map (technical specification, run and provider contracts):
 * - endpoint transport rules: https anywhere; http ONLY for literal
 *   loopback or explicitly validated localhost; embedded credentials,
 *   query/fragment and other protocols rejected;
 * - settings schema + cross-field consistency (aliases unique, every
 *   referenced alias configured, confirmation implies local);
 * - credential sourcing from the environment (empty means unset),
 *   including the default-process.env path;
 * - storage: singleton, revisioned, stale-write 409, first-save
 *   conflict, consistency re-check, persistence across reopen;
 * - role resolution (override ?? default, fail closed) and the
 *   local-only routing policy;
 * - the typed error factories carry the documented statuses.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  LITELLM_KEY_ENV_NAME,
  evaluateLocalOnlyModel,
  evaluateLocalOnlyRoute,
  findModelRoute,
  litellmApiKeyFromEnv,
  loadProviderSettings,
  parseProviderSettingsInput,
  resolveModelForRole,
  resolveModelRouteForRole,
  saveProviderSettings,
  validateEndpointUrl,
  type ProviderSettings,
  type ProviderSettingsInput,
} from '../../src/server/provider/settings.js';
import {
  ProviderError,
  invalidEndpointError,
  invalidSettingsError,
  localOnlyDenialError,
  staleSettingsRevisionError,
  unknownRoleError,
} from '../../src/server/provider/errors.js';

let app: AppDatabase;
let sandboxRoot: string;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-provider-settings-'));
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
  delete process.env[LITELLM_KEY_ENV_NAME];
});

function validInput(overrides: Partial<ProviderSettingsInput> = {}): ProviderSettingsInput {
  return {
    endpoint: 'https://litellm.example.com:4000',
    defaultModel: 'local-main',
    models: [
      { alias: 'local-main', classification: 'local', operatorConfirmedLocal: true },
      { alias: 'cloud-fallback', classification: 'cloud', operatorConfirmedLocal: false },
    ],
    roleOverrides: {},
    reviewerAlternatives: [],
    ...overrides,
  };
}

describe('validateEndpointUrl', () => {
  it('accepts https for any host', async () => {
    const result = await validateEndpointUrl('https://litellm.example.com:4000');
    expect(result).toEqual({ ok: true, normalized: 'https://litellm.example.com:4000/' });
  });

  it('accepts http for literal loopback addresses', async () => {
    for (const url of ['http://127.0.0.1:4000', 'http://127.1.2.3:80', 'http://[::1]:4000']) {
      const result = await validateEndpointUrl(url);
      expect(result.ok, url).toBe(true);
    }
  });

  it('accepts http localhost only when every resolved address is loopback', async () => {
    const loopbackOnly = await validateEndpointUrl('http://localhost:4000', {
      resolveHostname: async () => ['127.0.0.1'],
    });
    expect(loopbackOnly.ok).toBe(true);

    const ipv6 = await validateEndpointUrl('http://localhost:4000', {
      resolveHostname: async () => ['::1'],
    });
    expect(ipv6.ok).toBe(true);

    const mixed = await validateEndpointUrl('http://localhost:4000', {
      resolveHostname: async () => ['127.0.0.1', '10.0.0.5'],
    });
    expect(mixed).toEqual({
      ok: false,
      reason: 'localhost does not resolve exclusively to loopback addresses',
    });
  });

  it('uses real DNS for localhost when no resolver is injected', async () => {
    // localhost resolves through the OS resolver on every supported
    // platform (hosts file); every address must be loopback.
    const result = await validateEndpointUrl('http://localhost:4000');
    expect(result.ok).toBe(true);
  });

  it('rejects localhost that does not resolve', async () => {
    const result = await validateEndpointUrl('http://localhost:4000', {
      resolveHostname: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    expect(result).toEqual({ ok: false, reason: 'localhost does not resolve' });
  });

  it('rejects http for non-loopback hosts', async () => {
    const result = await validateEndpointUrl('http://litellm.example.com:4000');
    expect(result).toEqual({
      ok: false,
      reason: 'http endpoints require literal loopback or localhost; use https for other hosts',
    });
  });

  it('rejects embedded credentials', async () => {
    const result = await validateEndpointUrl('http://user:pass@127.0.0.1:4000');
    expect(result).toEqual({ ok: false, reason: 'endpoint must not carry embedded credentials' });
  });

  it('rejects query and fragment', async () => {
    const query = await validateEndpointUrl('https://x.example.com/v1?k=1');
    expect(query).toEqual({ ok: false, reason: 'endpoint must not carry a query or fragment' });
    const fragment = await validateEndpointUrl('https://x.example.com/v1#frag');
    expect(fragment).toEqual({ ok: false, reason: 'endpoint must not carry a query or fragment' });
  });

  it('rejects other protocols', async () => {
    const ftp = await validateEndpointUrl('ftp://127.0.0.1');
    expect(ftp.ok).toBe(false);
    const ws = await validateEndpointUrl('ws://localhost:4000');
    expect(ws.ok).toBe(false);
    if (!ws.ok) {
      expect(ws.reason).toContain('not allowed');
    }
  });

  it('rejects RFC1918 http literals without the explicit flag', async () => {
    for (const url of [
      'http://10.0.0.5:4000',
      'http://172.16.0.1:4000',
      'http://172.31.255.255:4000',
      'http://192.168.100.49:4000',
    ]) {
      expect(await validateEndpointUrl(url)).toEqual({
        ok: false,
        reason:
          'http endpoints for private-LAN addresses require explicit operator confirmation (allowPrivateLanHttp); use https otherwise',
      });
      expect(await validateEndpointUrl(url, {}, { allowPrivateLanHttp: false })).toEqual(
        expect.objectContaining({ ok: false }),
      );
    }
  });

  it('accepts RFC1918 http literals only with allowPrivateLanHttp', async () => {
    for (const url of [
      'http://10.255.255.255:4000',
      'http://172.16.0.1:4000',
      'http://172.31.255.255:4000',
      'http://192.168.100.49:4000',
    ]) {
      expect(await validateEndpointUrl(url, {}, { allowPrivateLanHttp: true })).toEqual({
        ok: true,
        normalized: `${url}/`,
        transportException: 'private-lan-http',
      });
    }
  });

  it('does not allowlist 172.15/172.32 boundary or public IP http', async () => {
    for (const url of [
      'http://172.15.255.255:4000',
      'http://172.32.0.1:4000',
      'http://8.8.8.8:4000',
      'http://169.254.1.1:4000',
      'http://224.0.0.1:4000',
    ]) {
      expect(await validateEndpointUrl(url, {}, { allowPrivateLanHttp: true })).toEqual(
        expect.objectContaining({ ok: false }),
      );
    }
  });

  it('never allowlists DNS hostnames or embedded credentials over http', async () => {
    expect(
      await validateEndpointUrl('http://litellm.lan:4000', {}, { allowPrivateLanHttp: true }),
    ).toEqual(expect.objectContaining({ ok: false }));
    expect(
      await validateEndpointUrl(
        'http://user:pass@192.168.1.10:4000',
        {},
        {
          allowPrivateLanHttp: true,
        },
      ),
    ).toEqual({
      ok: false,
      reason: 'endpoint must not carry embedded credentials',
    });
  });

  it('flag does not relax loopback/https rules or mark ordinary endpoints', async () => {
    expect(
      await validateEndpointUrl('http://127.0.0.1:4000', {}, { allowPrivateLanHttp: true }),
    ).toEqual({
      ok: true,
      normalized: 'http://127.0.0.1:4000/',
    });
    expect(
      await validateEndpointUrl('https://192.168.1.10:4000', {}, { allowPrivateLanHttp: true }),
    ).toEqual({ ok: true, normalized: 'https://192.168.1.10:4000/' });
  });

  it('rejects empty and malformed URLs', async () => {
    expect(await validateEndpointUrl('')).toEqual({ ok: false, reason: 'endpoint is empty' });
    expect(await validateEndpointUrl('   ')).toEqual({ ok: false, reason: 'endpoint is empty' });
    const malformed = await validateEndpointUrl('not a url');
    expect(malformed).toEqual({ ok: false, reason: 'endpoint is not a valid absolute URL' });
  });
});

describe('parseProviderSettingsInput', () => {
  it('accepts a consistent payload', () => {
    const result = parseProviderSettingsInput(validInput());
    expect(result.ok).toBe(true);
  });

  it('rejects schema violations', () => {
    const emptyModels = parseProviderSettingsInput(validInput({ models: [] }));
    expect(emptyModels.ok).toBe(false);
    const badClassification = parseProviderSettingsInput({
      ...validInput(),
      models: [{ alias: 'x', classification: 'maybe', operatorConfirmedLocal: false }],
      defaultModel: 'x',
    });
    expect(badClassification.ok).toBe(false);
    const extraKey = parseProviderSettingsInput({ ...validInput(), surprise: true });
    expect(extraKey.ok).toBe(false);
  });

  it('rejects duplicate model aliases', () => {
    const result = parseProviderSettingsInput(
      validInput({
        models: [
          { alias: 'dup', classification: 'local', operatorConfirmedLocal: false },
          { alias: 'dup', classification: 'cloud', operatorConfirmedLocal: false },
        ],
        defaultModel: 'dup',
      }),
    );
    expect(result).toEqual({ ok: false, reason: 'duplicate model alias: dup' });
  });

  it('rejects an operator-confirmed alias that is not classified local', () => {
    const result = parseProviderSettingsInput(
      validInput({
        models: [
          {
            alias: 'cloud-main',
            classification: 'cloud',
            operatorConfirmedLocal: true,
          },
        ],
        defaultModel: 'cloud-main',
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('operator-confirmed local but classified cloud');
    }
  });

  it('rejects references to unconfigured aliases', () => {
    const badDefault = parseProviderSettingsInput(validInput({ defaultModel: 'ghost' }));
    expect(badDefault).toEqual({
      ok: false,
      reason: 'default model is not a configured alias: ghost',
    });

    const badOverride = parseProviderSettingsInput(
      validInput({ roleOverrides: { worker: 'ghost' } }),
    );
    expect(badOverride.ok).toBe(false);
    if (!badOverride.ok) {
      expect(badOverride.reason).toContain('role override for worker');
    }

    const badAlternative = parseProviderSettingsInput(
      validInput({ reviewerAlternatives: ['ghost'] }),
    );
    expect(badAlternative.ok).toBe(false);
    if (!badAlternative.ok) {
      expect(badAlternative.reason).toContain('reviewer alternative is not a configured alias');
    }
  });

  it('rejects duplicate reviewer alternatives', () => {
    const result = parseProviderSettingsInput(
      validInput({ reviewerAlternatives: ['local-main', 'local-main'] }),
    );
    expect(result).toEqual({ ok: false, reason: 'duplicate reviewer alternative: local-main' });
  });
});

describe('litellmApiKeyFromEnv', () => {
  it('reads the environment variable (empty means unset)', () => {
    delete process.env[LITELLM_KEY_ENV_NAME];
    expect(litellmApiKeyFromEnv({})).toBeUndefined();
    expect(litellmApiKeyFromEnv({ [LITELLM_KEY_ENV_NAME]: '' })).toBeUndefined();
    expect(litellmApiKeyFromEnv({ [LITELLM_KEY_ENV_NAME]: '   ' })).toBeUndefined();

    const keyValue = ['t', 'e', 's', 't', '-', 'v', 'a', 'l', 'u', 'e'].join('');
    expect(litellmApiKeyFromEnv({ [LITELLM_KEY_ENV_NAME]: keyValue })).toBe(keyValue);
  });

  it('defaults to the real process environment', () => {
    const keyValue = ['p', 'r', 'o', 'c', '-', 'v', 'a', 'l'].join('');
    process.env[LITELLM_KEY_ENV_NAME] = keyValue;
    expect(litellmApiKeyFromEnv()).toBe(keyValue);
    delete process.env[LITELLM_KEY_ENV_NAME];
    expect(litellmApiKeyFromEnv()).toBeUndefined();
  });
});

describe('provider settings storage', () => {
  it('loads null when never configured', () => {
    expect(loadProviderSettings(app)).toBeNull();
  });

  it('saves the singleton with revision 1 and round-trips', () => {
    const saved = saveProviderSettings(app, validInput(), 0, {
      now: () => new Date('2026-12-06T00:00:00.000Z'),
    });
    expect(saved.revision).toBe(1);
    expect(saved.updatedAt).toBe('2026-12-06T00:00:00.000Z');

    const loaded = loadProviderSettings(app);
    expect(loaded).toEqual({ ...validInput(), revision: 1, updatedAt: saved.updatedAt });

    // Singleton: a second save updates the same row.
    saveProviderSettings(app, validInput({ defaultModel: 'cloud-fallback' }), 1);
    const count = app
      .statement<{ c: number }>('SELECT COUNT(*) AS c FROM provider_settings')
      .get()!;
    expect(count.c).toBe(1);
    expect(loadProviderSettings(app)?.defaultModel).toBe('cloud-fallback');
    expect(loadProviderSettings(app)?.revision).toBe(2);
  });

  it('refuses a stale expected revision (typed 409)', () => {
    saveProviderSettings(app, validInput(), 0);
    try {
      saveProviderSettings(app, validInput(), 0);
      expect.unreachable('stale write should throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).statusCode).toBe(409);
      expect((error as ProviderError).message).toContain('expected revision 0, found 1');
    }
  });

  it('refuses a first save over existing settings (typed 409)', () => {
    saveProviderSettings(app, validInput(), 0);
    try {
      saveProviderSettings(app, validInput({ defaultModel: 'cloud-fallback' }), 0);
      expect.unreachable('conflicting first save should throw');
    } catch (error) {
      expect((error as ProviderError).statusCode).toBe(409);
    }
  });

  it('re-checks consistency for direct callers (typed 400)', () => {
    try {
      saveProviderSettings(app, validInput({ defaultModel: 'ghost' }), 0);
      expect.unreachable('inconsistent save should throw');
    } catch (error) {
      expect((error as ProviderError).statusCode).toBe(400);
    }
  });

  it('persists across a database reopen', () => {
    const dbPath = join(sandboxRoot, 'provider.sqlite');
    const first = openDatabase({ path: dbPath });
    runMigrations(first, allMigrations);
    saveProviderSettings(first, validInput(), 0);
    first.close();

    const second = openDatabase({ path: dbPath });
    try {
      const loaded = loadProviderSettings(second);
      expect(loaded?.endpoint).toBe('https://litellm.example.com:4000');
      expect(loaded?.revision).toBe(1);
    } finally {
      second.close();
    }
  });
});

// F5 remediation slice 3 (finding 3, P2): the operator-editable retry
// timing rides the versioned provider settings document (ADR 0008: "the
// retry window and each delay are CONFIGURABLE"). The settings surface
// validates the shape; the ABSENCE of the field keeps the shipped ADR 0008
// defaults (the consumers resolve absent -> defaults — nothing here
// rewrites the defaults).
describe('provider settings retryConfig (finding 3 / remediation slice 3)', () => {
  it('parses a valid retryConfig through unchanged', () => {
    const result = parseProviderSettingsInput(
      validInput({ retryConfig: { retryDelaysSeconds: [1, 2, 3], fallbackDelaySeconds: 4 } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.retryConfig).toEqual({
      retryDelaysSeconds: [1, 2, 3],
      fallbackDelaySeconds: 4,
    });
  });

  it('parses settings WITHOUT retryConfig (absent keeps the shipped defaults)', () => {
    const result = parseProviderSettingsInput(validInput());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.retryConfig).toBeUndefined();
  });

  it('rejects malformed retryConfig shapes (schema level)', () => {
    const malformed: Array<readonly [string, unknown]> = [
      ['empty retry window', { retryDelaysSeconds: [], fallbackDelaySeconds: 60 }],
      ['negative retry delay', { retryDelaysSeconds: [5, -1], fallbackDelaySeconds: 60 }],
      ['negative fallback delay', { retryDelaysSeconds: [5], fallbackDelaySeconds: -1 }],
      ['non-finite fallback delay', { retryDelaysSeconds: [5], fallbackDelaySeconds: Infinity }],
      ['non-finite retry delay', { retryDelaysSeconds: [Number.NaN], fallbackDelaySeconds: 60 }],
      ['non-array retry delays', { retryDelaysSeconds: '5', fallbackDelaySeconds: 60 }],
      ['non-numeric delay entry', { retryDelaysSeconds: ['5'], fallbackDelaySeconds: 60 }],
      ['null delay entry', { retryDelaysSeconds: [null], fallbackDelaySeconds: 60 }],
      [
        'unknown key inside retryConfig',
        { retryDelaysSeconds: [5], fallbackDelaySeconds: 60, extra: 1 },
      ],
      ['missing fallbackDelaySeconds', { retryDelaysSeconds: [5] }],
      ['missing retryDelaysSeconds', { fallbackDelaySeconds: 60 }],
      ['non-object retryConfig', 5],
      ['null retryConfig', null],
      // Slice-3 review round-1 finding 2: the supported precision is WHOLE
      // seconds and every value times 1000 must be a safe integer (a
      // fractional second produces a fractional epoch-ms deadline; a huge
      // value overflows to Infinity; both would pass a bare finite check
      // and then fail the schedule store's integer requirement).
      ['fractional retry delay', { retryDelaysSeconds: [0.5], fallbackDelaySeconds: 60 }],
      ['overflowing retry delay', { retryDelaysSeconds: [1e308], fallbackDelaySeconds: 60 }],
      [
        'unsafe-millisecond retry delay',
        { retryDelaysSeconds: [9007199254741], fallbackDelaySeconds: 60 },
      ],
      ['overflowing fallback delay', { retryDelaysSeconds: [5], fallbackDelaySeconds: 1e308 }],
    ];
    for (const [label, retryConfig] of malformed) {
      const result = parseProviderSettingsInput({ ...validInput(), retryConfig });
      expect(result.ok, `expected rejection: ${label}`).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain('retryConfig');
      }
    }
  });

  it('round-trips a stored retryConfig', () => {
    saveProviderSettings(
      app,
      validInput({ retryConfig: { retryDelaysSeconds: [1, 2], fallbackDelaySeconds: 3 } }),
      0,
    );
    expect(loadProviderSettings(app)?.retryConfig).toEqual({
      retryDelaysSeconds: [1, 2],
      fallbackDelaySeconds: 3,
    });
  });

  it("stores retry timing as ABSENT (NULL column) when not configured — the defaults stay the consumers' resolution", () => {
    saveProviderSettings(app, validInput(), 0);
    const row = app
      .statement<{ retryConfigJson: string | null }>(
        'SELECT retry_config_json AS retryConfigJson FROM provider_settings WHERE id = 1',
      )
      .get()!;
    expect(row.retryConfigJson).toBeNull();
    expect(loadProviderSettings(app)?.retryConfig).toBeUndefined();
  });

  it('refuses a malformed retryConfig for direct callers (typed 400) and leaves the stored document unchanged', () => {
    saveProviderSettings(
      app,
      validInput({ retryConfig: { retryDelaysSeconds: [9], fallbackDelaySeconds: 9 } }),
      0,
    );
    try {
      saveProviderSettings(
        app,
        validInput({ retryConfig: { retryDelaysSeconds: [], fallbackDelaySeconds: 9 } }),
        1,
      );
      expect.unreachable('a malformed retryConfig save should throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).statusCode).toBe(400);
    }
    // The refused write left the stored document untouched (revision + value).
    const loaded = loadProviderSettings(app);
    expect(loaded?.revision).toBe(1);
    expect(loaded?.retryConfig).toEqual({ retryDelaysSeconds: [9], fallbackDelaySeconds: 9 });
  });

  it('persists retryConfig across a database reopen (restart)', () => {
    const dbPath = join(sandboxRoot, 'provider-retry-config.sqlite');
    const first = openDatabase({ path: dbPath });
    runMigrations(first, allMigrations);
    saveProviderSettings(
      first,
      validInput({ retryConfig: { retryDelaysSeconds: [2, 4], fallbackDelaySeconds: 8 } }),
      0,
    );
    first.close();

    const second = openDatabase({ path: dbPath });
    try {
      expect(loadProviderSettings(second)?.retryConfig).toEqual({
        retryDelaysSeconds: [2, 4],
        fallbackDelaySeconds: 8,
      });
    } finally {
      second.close();
    }
  });
});

describe('role resolution + local-only policy', () => {
  function storedSettings(): ProviderSettings {
    return { ...validInput(), revision: 1, updatedAt: '2026-12-06T00:00:00.000Z' };
  }

  it('resolves override ?? default', () => {
    const settings = storedSettings();
    expect(resolveModelForRole(settings, 'coordinator')).toBe('local-main');
    expect(
      resolveModelForRole({ ...settings, roleOverrides: { worker: 'cloud-fallback' } }, 'worker'),
    ).toBe('cloud-fallback');
    expect(resolveModelRouteForRole(settings, 'reviewer').classification).toBe('local');
  });

  it('fails closed when stored settings disagree with the consistency rules', () => {
    const broken = { ...storedSettings(), defaultModel: 'ghost' };
    try {
      resolveModelRouteForRole(broken, 'coordinator');
      expect.unreachable('unresolvable role should throw');
    } catch (error) {
      expect((error as ProviderError).statusCode).toBe(400);
    }
  });

  it('allows only operator-confirmed local aliases for local-only routing', () => {
    const settings = storedSettings();
    const allowed = evaluateLocalOnlyRoute(settings, 'coordinator');
    expect(allowed).toEqual({ allowed: true, alias: 'local-main', classification: 'local' });

    const cloud = evaluateLocalOnlyRoute(
      { ...settings, roleOverrides: { reviewer: 'cloud-fallback' } },
      'reviewer',
    );
    expect(cloud.allowed).toBe(false);
    expect(cloud.classification).toBe('cloud');
    expect(cloud.reason).toContain('classified cloud');

    const unconfirmed = evaluateLocalOnlyRoute(
      {
        ...settings,
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: false }],
      },
      'coordinator',
    );
    expect(unconfirmed.allowed).toBe(false);
    expect(unconfirmed.reason).toContain('lacks operator confirmation');

    const unknown = evaluateLocalOnlyRoute(
      {
        ...settings,
        models: [{ alias: 'local-main', classification: 'unknown', operatorConfirmedLocal: false }],
      },
      'coordinator',
    );
    expect(unknown.allowed).toBe(false);
    expect(unknown.classification).toBe('unknown');
  });
});

describe('provider error factories', () => {
  it('carry the documented statuses and messages', () => {
    expect(invalidEndpointError('x').statusCode).toBe(400);
    expect(invalidSettingsError('x').statusCode).toBe(400);
    expect(staleSettingsRevisionError(1, 2).statusCode).toBe(409);
    expect(staleSettingsRevisionError(1, 2).message).toContain('expected revision 1, found 2');
    expect(unknownRoleError('x').statusCode).toBe(400);
    expect(unknownRoleError('x').message).toContain('x');

    const denial = localOnlyDenialError('my-alias', 'cloud');
    expect(denial.statusCode).toBe(403);
    expect(denial.message).toContain('my-alias');
    expect(denial.message).toContain('cloud');
  });
});

// --- F5-3 slice 3: route-targeted fallback helpers --------------------------
// The fallback re-dispatch targets a SPECIFIC configured route (the
// schedule's recorded alternative), not the role-resolved route: the
// alias lookup + the model-level local-only evaluation are the policy
// primitives it (and the claim/call backstops) recheck against.
describe('findModelRoute + evaluateLocalOnlyModel (F5-3 slice 3)', () => {
  const settings: ProviderSettings = {
    endpoint: 'http://127.0.0.1:1',
    defaultModel: 'local-main',
    models: [
      { alias: 'local-main', classification: 'local', operatorConfirmedLocal: true },
      { alias: 'local-alt', classification: 'local', operatorConfirmedLocal: true },
      { alias: 'local-unconfirmed', classification: 'local', operatorConfirmedLocal: false },
      { alias: 'cloud-alt', classification: 'cloud', operatorConfirmedLocal: false },
      { alias: 'mystery', classification: 'unknown', operatorConfirmedLocal: false },
    ],
    roleOverrides: {},
    reviewerAlternatives: ['local-alt', 'cloud-alt'],
    revision: 1,
    updatedAt: '2026-12-06T00:00:00.000Z',
  };

  it('findModelRoute resolves a CONFIGURED alias and nothing else', () => {
    expect(findModelRoute(settings, 'local-alt')?.alias).toBe('local-alt');
    expect(findModelRoute(settings, 'local-alt')?.classification).toBe('local');
    expect(findModelRoute(settings, 'local-alt')?.operatorConfirmedLocal).toBe(true);
    // An alias the settings no longer offer (removed model) is NOT found —
    // the fallback recheck treats it as impermissible, never re-targets.
    expect(findModelRoute(settings, 'removed-alt')).toBeUndefined();
  });

  it('evaluateLocalOnlyModel enforces local + operator-confirmed per model', () => {
    const local = evaluateLocalOnlyModel(findModelRoute(settings, 'local-alt')!);
    expect(local.allowed).toBe(true);
    expect(local.alias).toBe('local-alt');

    const unconfirmed = evaluateLocalOnlyModel(findModelRoute(settings, 'local-unconfirmed')!);
    expect(unconfirmed.allowed).toBe(false);
    expect(unconfirmed.reason).toContain('lacks operator confirmation');

    const cloud = evaluateLocalOnlyModel(findModelRoute(settings, 'cloud-alt')!);
    expect(cloud.allowed).toBe(false);
    expect(cloud.classification).toBe('cloud');
    expect(cloud.reason).toContain('classified cloud');

    const unknown = evaluateLocalOnlyModel(findModelRoute(settings, 'mystery')!);
    expect(unknown.allowed).toBe(false);
    expect(unknown.classification).toBe('unknown');
  });

  it('evaluateLocalOnlyRoute stays consistent with the model-level evaluation', () => {
    // The role-based evaluation resolves the role route and defers to the
    // SAME model-level check (no behavior change from the refactor).
    const viaRole = evaluateLocalOnlyRoute(settings, 'reviewer');
    const viaModel = evaluateLocalOnlyModel(findModelRoute(settings, 'local-main')!);
    expect(viaRole.allowed).toBe(viaModel.allowed);
    expect(viaRole.alias).toBe(viaModel.alias);
  });
});
