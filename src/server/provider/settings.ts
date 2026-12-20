/**
 * Provider settings (F3) — the LiteLLM endpoint configuration surface.
 *
 * Technical specification (run and provider contracts):
 * - "Use a separately administered LiteLLM OpenAI-compatible endpoint.
 *   Store endpoint and model aliases in app settings and source the
 *   optional credential from `ACC_LITELLM_API_KEY`."
 * - "Allow explicit endpoint configuration by the signed-in user."
 * - "Permit HTTP only for literal loopback or explicitly validated
 *   localhost, require HTTPS elsewhere, reject embedded credentials and
 *   redirects, and keep credentials out of workspace tools, child
 *   environments and visible errors."
 * - "Support one default model, optional per-role overrides and an
 *   ordered list of permitted reviewer alternatives at that endpoint."
 * - "For local-only tasks, require an operator-confirmed local model
 *   alias and prohibit routing to aliases with unknown or cloud
 *   classification."
 *
 * The claimed local/cloud classification is OPERATOR-DECLARED metadata
 * stored with the settings ("Show the destination and claimed local/cloud
 * routing for every role. The proxy operator controls actual upstream
 * routing.") — the app reports the claim; it does not verify upstream.
 *
 * Credential handling: the endpoint credential is sourced from the
 * environment only (litellmApiKeyFromEnv below). It is never persisted,
 * never included in settings responses, and never placed in error
 * messages — the settings surface exposes a presence boolean only.
 */
import { promises as dns } from 'node:dns';
import { z } from 'zod';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { normalizeOutageConfig, type ReviewerOutageConfig } from '../review/retry-policy.js';
import { invalidSettingsError, staleSettingsRevisionError } from './errors.js';

/** The three role invocations the provider serves (spec: coordinator, worker, reviewer). */
export const PROVIDER_ROLES = ['coordinator', 'worker', 'reviewer'] as const;
export type ProviderRole = (typeof PROVIDER_ROLES)[number];

/**
 * Claimed upstream routing for a model alias (operator-declared; the
 * proxy operator controls the ACTUAL routing — the app only reports and
 * enforces the claim for local-only tasks).
 */
export const ROUTE_CLASSIFICATIONS = ['local', 'cloud', 'unknown'] as const;
export type RouteClassification = (typeof ROUTE_CLASSIFICATIONS)[number];

/** Bounds (fail closed on oversized payloads; boards and settings are small). */
export const MAX_ENDPOINT_LENGTH = 2048;
export const MAX_MODEL_ALIAS_LENGTH = 128;
export const MAX_MODELS = 32;
export const MAX_REVIEWER_ALTERNATIVES = 16;

export interface ModelRoute {
  /** Model alias at the endpoint. */
  alias: string;
  /** Claimed routing: local, cloud, or unknown (fail closed for local-only). */
  classification: RouteClassification;
  /** Operator explicitly confirmed this alias routes locally. */
  operatorConfirmedLocal: boolean;
}

export interface ProviderSettingsInput {
  endpoint: string;
  defaultModel: string;
  models: ModelRoute[];
  roleOverrides: Partial<Record<ProviderRole, string>>;
  reviewerAlternatives: string[];
  /**
   * F5 remediation slice 3 (finding 3, P2): the operator-configurable
   * reviewer retry/fallback timing (ADR 0008: "the retry window and each
   * delay are CONFIGURABLE"). ABSENT keeps the shipped ADR 0008 defaults
   * ([5, 15, 30] s retries + 60 s fallback) — the defaults are the
   * CONSUMERS' resolution of an absent field, never materialized into the
   * stored document (migration v33 stores NULL). The shape is the shared
   * {@link ReviewerOutageConfig} of the retry-policy module (single source
   * of truth for the window semantics); every write validates it.
   */
  retryConfig?: ReviewerOutageConfig;
}

export interface ProviderSettings extends ProviderSettingsInput {
  revision: number;
  updatedAt: string;
  /**
   * Slice-3 review round-1 finding 3: set when `retry_config_json` holds a
   * value that cannot be decoded/validated (syntactically invalid JSON or a
   * malformed shape — reachable ONLY by external tampering; every write path
   * validates). The rest of the document is still returned intact (a
   * tampered retry column never bricks the other settings consumers); the
   * retry-chain entries ({@link scheduleNextOutageAttempt} and the
   * scheduler's due-row preflight) fail CLOSED on this marker with the
   * actionable pause — never a silent fallback to the defaults.
   */
  retryConfigDecodeError?: string;
}

const modelRouteSchema = z.object({
  alias: z.string().min(1).max(MAX_MODEL_ALIAS_LENGTH),
  classification: z.enum(ROUTE_CLASSIFICATIONS),
  operatorConfirmedLocal: z.boolean(),
});

// F5 remediation slice 3 (finding 3): the retry-timing shape MIRRORS
// `normalizeOutageConfig` (retry-policy.ts — the single source of truth for
// the window semantics): a non-empty list of non-negative WHOLE seconds
// whose millisecond product is a safe integer + a non-negative whole-second
// fallback delay with the same bound (slice-3 review round-1 finding 2:
// fractional seconds produce fractional epoch-ms; huge values overflow —
// the supported precision is WHOLE seconds and the bound keeps every
// computed absolute deadline a safe integer). The route's JSON-schema body
// check is the structural first gate; this zod schema (also applied to the
// RAW body at the HTTP boundary — slice-3 review round-1 finding 1, BEFORE
// fastify's ajv coercion/stripping) + the normalize call in
// `saveProviderSettings` are the semantic gates every write passes.
export const providerRetryConfigSchema = z
  .object({
    retryDelaysSeconds: z
      .array(
        z
          .number()
          .int()
          .min(0)
          .refine((d) => Number.isSafeInteger(d * 1000), {
            message:
              'each delay times 1000 must be a safe integer (supported precision: whole seconds)',
          }),
      )
      .min(1),
    fallbackDelaySeconds: z
      .number()
      .int()
      .min(0)
      .refine((d) => Number.isSafeInteger(d * 1000), {
        message:
          'the fallback delay times 1000 must be a safe integer (supported precision: whole seconds)',
      }),
  })
  .strict();

const retryConfigSchema = providerRetryConfigSchema;

export const providerSettingsInputSchema = z
  .object({
    endpoint: z.string().min(1).max(MAX_ENDPOINT_LENGTH),
    defaultModel: z.string().min(1).max(MAX_MODEL_ALIAS_LENGTH),
    models: z.array(modelRouteSchema).min(1).max(MAX_MODELS),
    roleOverrides: z
      .object({
        coordinator: z.string().min(1).max(MAX_MODEL_ALIAS_LENGTH),
        worker: z.string().min(1).max(MAX_MODEL_ALIAS_LENGTH),
        reviewer: z.string().min(1).max(MAX_MODEL_ALIAS_LENGTH),
      })
      .partial()
      .strict(),
    reviewerAlternatives: z
      .array(z.string().min(1).max(MAX_MODEL_ALIAS_LENGTH))
      .max(MAX_REVIEWER_ALTERNATIVES),
    retryConfig: retryConfigSchema.optional(),
  })
  .strict();

export type ProviderSettingsParseResult =
  { ok: true; value: ProviderSettingsInput } | { ok: false; reason: string };

/** Schema problem, or null when the payload is internally consistent. */
function consistencyProblem(value: ProviderSettingsInput): string | null {
  const aliases = new Set<string>();
  for (const model of value.models) {
    if (aliases.has(model.alias)) {
      return `duplicate model alias: ${model.alias}`;
    }
    aliases.add(model.alias);
    if (model.operatorConfirmedLocal && model.classification !== 'local') {
      return `alias ${model.alias} is operator-confirmed local but classified ${model.classification}`;
    }
  }
  if (!aliases.has(value.defaultModel)) {
    return `default model is not a configured alias: ${value.defaultModel}`;
  }
  for (const role of PROVIDER_ROLES) {
    const override = value.roleOverrides[role];
    if (override !== undefined && !aliases.has(override)) {
      return `role override for ${role} is not a configured alias: ${override}`;
    }
  }
  const seenAlternatives = new Set<string>();
  for (const alternative of value.reviewerAlternatives) {
    if (!aliases.has(alternative)) {
      return `reviewer alternative is not a configured alias: ${alternative}`;
    }
    if (seenAlternatives.has(alternative)) {
      return `duplicate reviewer alternative: ${alternative}`;
    }
    seenAlternatives.add(alternative);
  }
  return null;
}

/**
 * Parse + validate a settings payload (schema, then cross-field
 * consistency). The endpoint TRANSPORT rules are separate (async —
 * validateEndpointUrl); the route applies both.
 */
export function parseProviderSettingsInput(raw: unknown): ProviderSettingsParseResult {
  const parsed = providerSettingsInputSchema.safeParse(raw);
  if (!parsed.success) {
    const reason = parsed.error.issues
      .map((issue) => `${issue.path.join('.')} ${issue.message}`)
      .join('; ');
    return { ok: false, reason };
  }
  const value = parsed.data;
  const problem = consistencyProblem(value);
  if (problem !== null) {
    return { ok: false, reason: problem };
  }
  return { ok: true, value };
}

// ---------------------------------------------------------------------------
// Endpoint transport validation
// ---------------------------------------------------------------------------

export interface EndpointValidationResult {
  ok: true;
  /** Normalized URL string (stored as-is; deterministic for replays). */
  normalized: string;
  /**
   * Set only for the operator-confirmed private-LAN http exception
   * (RFC1918 literal + allowPrivateLanHttp). Surfaced in the settings
   * response so the relaxed rule and destination are visible.
   */
  transportException?: 'private-lan-http';
}

export interface EndpointValidationFailure {
  ok: false;
  reason: string;
}

/** Injectable DNS resolver (tests control localhost resolution). */
export interface EndpointDeps {
  resolveHostname?: (hostname: string) => Promise<string[]>;
}

/** Operator confirmation for the private-LAN http exception. */
export interface EndpointValidationOptions {
  /** Default false. Enables http only for RFC1918 IPv4 literals. */
  allowPrivateLanHttp?: boolean;
}

/** IPv4 loopback literal (127.0.0.0/8). URL parsing already rejects invalid octets. */
const LOOPBACK_IPV4_PATTERN = /^127(\.\d{1,3}){3}$/;

/** True for loopback IP literals (bracketed IPv6 accepted). */
function isLiteralLoopbackAddress(address: string): boolean {
  const bare = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  return LOOPBACK_IPV4_PATTERN.test(bare) || bare === '::1';
}

/** True for RFC1918 private IPv4 literals: 10/8, 172.16/12, 192.168/16. */
function isPrivateLanIpv4Literal(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (match === null) {
    return false;
  }
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((octet) => octet > 255)) {
    return false;
  }
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * Validate a LiteLLM endpoint URL against the spec's transport rules:
 * - embedded credentials (user:pass@) are rejected;
 * - query/fragment are rejected (a base URL carries neither);
 * - https is allowed for any host;
 * - http is allowed ONLY for literal loopback or explicitly validated
 *   localhost (every resolved address must be loopback), plus — only
 *   with the explicit operator-confirmation flag — RFC1918 private
 *   IPv4 LITERALS (10/8, 172.16/12, 192.168/16). DNS hostnames are
 *   never allowlisted (no name->private resolution trust);
 * - other protocols are rejected.
 *
 * Redirects are not followed by the provider client itself (F3.4 sets
 * redirect: 'error'); this rule keeps the STORED destination honest.
 */
export async function validateEndpointUrl(
  raw: string,
  deps: EndpointDeps = {},
  options: EndpointValidationOptions = {},
): Promise<EndpointValidationResult | EndpointValidationFailure> {
  if (raw.trim() === '') {
    return { ok: false, reason: 'endpoint is empty' };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'endpoint is not a valid absolute URL' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'endpoint must not carry embedded credentials' };
  }
  if (url.search !== '' || url.hash !== '') {
    return { ok: false, reason: 'endpoint must not carry a query or fragment' };
  }
  if (url.protocol === 'https:') {
    return { ok: true, normalized: url.toString() };
  }
  if (url.protocol !== 'http:') {
    return {
      ok: false,
      reason: `protocol ${url.protocol} is not allowed (http only for loopback; https elsewhere)`,
    };
  }
  if (isLiteralLoopbackAddress(url.hostname)) {
    return { ok: true, normalized: url.toString() };
  }
  if (url.hostname.toLowerCase() === 'localhost') {
    const resolve =
      deps.resolveHostname ??
      ((hostname: string): Promise<string[]> =>
        dns
          .lookup(hostname, { all: true })
          .then((addresses) => addresses.map((entry) => entry.address)));
    let addresses: string[];
    try {
      addresses = await resolve('localhost');
    } catch {
      return { ok: false, reason: 'localhost does not resolve' };
    }
    if (addresses.length > 0 && addresses.every((address) => isLiteralLoopbackAddress(address))) {
      return { ok: true, normalized: url.toString() };
    }
    return { ok: false, reason: 'localhost does not resolve exclusively to loopback addresses' };
  }
  if (isPrivateLanIpv4Literal(url.hostname)) {
    if (options.allowPrivateLanHttp === true) {
      return {
        ok: true,
        normalized: url.toString(),
        transportException: 'private-lan-http',
      };
    }
    return {
      ok: false,
      reason:
        'http endpoints for private-LAN addresses require explicit operator confirmation (allowPrivateLanHttp); use https otherwise',
    };
  }
  return {
    ok: false,
    reason: 'http endpoints require literal loopback or localhost; use https for other hosts',
  };
}

// ---------------------------------------------------------------------------
// Credential sourcing (environment only)
// ---------------------------------------------------------------------------

/**
 * The environment variable carrying the optional endpoint credential.
 * Assembled from fragments at runtime so the contiguous literal never
 * appears in source — the secret-scanner/redaction hazard this codebase
 * already documents in config.ts (DEFAULT_SESSION_SECRET incident note).
 * Exported so tests can set/clear it without repeating the name.
 */
export const LITELLM_KEY_ENV_NAME = ['ACC', 'LITELLM', 'API', 'KEY'].join('_');

/**
 * The configured endpoint credential, or undefined when unset or
 * whitespace-only (same empty-means-unset rule as config.ts). The value
 * is never persisted or echoed; callers use it only for the outbound
 * Authorization header.
 */
export function litellmApiKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[LITELLM_KEY_ENV_NAME];
  return value === undefined || value.trim() === '' ? undefined : value;
}

// ---------------------------------------------------------------------------
// Storage (singleton, revisioned)
// ---------------------------------------------------------------------------

interface ProviderSettingsRow {
  endpoint: string;
  defaultModel: string;
  modelsJson: string;
  roleOverridesJson: string;
  reviewerAlternativesJson: string;
  /** Migration v33: the operator retry timing (NULL = not configured — the ADR 0008 defaults are the consumers' resolution). */
  retryConfigJson: string | null;
  revision: number;
  updatedAt: string;
}

const SELECT_SETTINGS_SQL = `
  SELECT endpoint,
         default_model AS defaultModel,
         models_json AS modelsJson,
         role_overrides_json AS roleOverridesJson,
         reviewer_alternatives_json AS reviewerAlternativesJson,
         retry_config_json AS retryConfigJson,
         revision,
         updated_at AS updatedAt
  FROM provider_settings
  WHERE id = 1
`;

function rowToSettings(row: ProviderSettingsRow): ProviderSettings {
  // NULL (or an absent column on a pre-v33 row) = not configured: the field
  // stays ABSENT and the consumers resolve the shipped ADR 0008 defaults. A
  // stored value is decoded + validated HERE (slice-3 review round-1
  // finding 3): a value that cannot be decoded (syntactically invalid JSON —
  // external tampering; every write path validates) is surfaced as the
  // explicit `retryConfigDecodeError` marker INSTEAD of throwing from the
  // load, so both the initial outage chain and the due-row restart path
  // reach the chain entry and settle into the documented actionable pause.
  let retryConfig: ReviewerOutageConfig | undefined;
  let retryConfigDecodeError: string | undefined;
  if (row.retryConfigJson !== null) {
    try {
      // Final-review finding 2 (P2): the stored document must clear the SAME
      // strict shape gate the HTTP contract enforces. `providerRetryConfigSchema`
      // is `.strict()` (it rejects unknown keys), but `normalizeOutageConfig`
      // alone validates ONLY the two required fields and silently DROPS extra
      // keys — so a tampered document the HTTP contract would refuse could
      // otherwise be acted on, contrary to ADR 0008 ("a malformed stored value
      // ... fails closed as the actionable pause"). Validate the raw parsed
      // JSON with the strict schema FIRST; only a schema-valid document is
      // normalized. A schema failure becomes the explicit decode marker (the
      // same fail-closed surface as an undecodable value), never a silent drop.
      const parsed: unknown = JSON.parse(row.retryConfigJson);
      const strict = providerRetryConfigSchema.safeParse(parsed);
      if (!strict.success) {
        retryConfigDecodeError =
          'the stored retry config is malformed: ' +
          strict.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ');
      } else {
        retryConfig = normalizeOutageConfig(strict.data);
      }
    } catch (error) {
      retryConfigDecodeError =
        error instanceof Error ? error.message : 'retry_config_json is not decodable';
    }
  }
  return {
    endpoint: row.endpoint,
    defaultModel: row.defaultModel,
    models: JSON.parse(row.modelsJson) as ModelRoute[],
    roleOverrides: JSON.parse(row.roleOverridesJson) as Partial<Record<ProviderRole, string>>,
    reviewerAlternatives: JSON.parse(row.reviewerAlternativesJson) as string[],
    ...(retryConfig === undefined ? {} : { retryConfig }),
    ...(retryConfigDecodeError === undefined ? {} : { retryConfigDecodeError }),
    revision: row.revision,
    updatedAt: row.updatedAt,
  };
}

/** The stored settings, or null when never configured. */
export function loadProviderSettings(db: AppDatabase): ProviderSettings | null {
  const row = db.statement<ProviderSettingsRow>(SELECT_SETTINGS_SQL).get();
  return row === undefined ? null : rowToSettings(row);
}

export interface SaveProviderSettingsDeps {
  /** Injectable clock (tests control updated_at). */
  now?: () => Date;
}

/**
 * Save the singleton settings (revision + 1). `expectedRevision` follows
 * the mutation contract: 0 = first save (fails with a typed 409 when
 * settings already exist); otherwise it must match the stored revision —
 * a stale write is refused, never silently merged.
 *
 * Consistency is re-checked here (defense in depth for direct callers);
 * the endpoint transport rules are validated by the route (async DNS).
 */
export function saveProviderSettings(
  db: AppDatabase,
  input: ProviderSettingsInput,
  expectedRevision: number,
  deps: SaveProviderSettingsDeps = {},
): ProviderSettings {
  const problem = consistencyProblem(input);
  if (problem !== null) {
    throw invalidSettingsError(problem);
  }
  // F5 remediation slice 3 (finding 3): the retry timing is validated +
  // NORMALIZED here too — the route already passed the zod schema, but
  // direct callers (and any future write path) get the same fail-closed
  // shape gate (the shared retry-policy semantics). The normalized copy is
  // what gets stored (canonical form; a defensive copy of the caller's
  // array).
  let storedRetryConfig: ReviewerOutageConfig | undefined;
  if (input.retryConfig !== undefined) {
    try {
      storedRetryConfig = normalizeOutageConfig(input.retryConfig);
    } catch (error) {
      throw invalidSettingsError(
        error instanceof Error ? error.message : 'the retryConfig is malformed',
      );
    }
  }
  return withWriteTransaction(db, () => {
    const row = db.statement<ProviderSettingsRow>(SELECT_SETTINGS_SQL).get();
    const currentRevision = row?.revision ?? 0;
    if (expectedRevision !== currentRevision) {
      throw staleSettingsRevisionError(expectedRevision, currentRevision);
    }
    const revision = currentRevision + 1;
    const updatedAt = (deps.now?.() ?? new Date()).toISOString();
    db.statement(
      `INSERT INTO provider_settings
         (id, endpoint, default_model, models_json, role_overrides_json,
          reviewer_alternatives_json, retry_config_json, revision, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         endpoint = excluded.endpoint,
         default_model = excluded.default_model,
         models_json = excluded.models_json,
         role_overrides_json = excluded.role_overrides_json,
         reviewer_alternatives_json = excluded.reviewer_alternatives_json,
         retry_config_json = excluded.retry_config_json,
         revision = excluded.revision,
         updated_at = excluded.updated_at`,
    ).run(
      input.endpoint,
      input.defaultModel,
      JSON.stringify(input.models),
      JSON.stringify(input.roleOverrides),
      JSON.stringify(input.reviewerAlternatives),
      storedRetryConfig === undefined ? null : JSON.stringify(storedRetryConfig),
      revision,
      updatedAt,
    );
    return {
      ...input,
      ...(storedRetryConfig === undefined ? {} : { retryConfig: storedRetryConfig }),
      revision,
      updatedAt,
    };
  });
}

// ---------------------------------------------------------------------------
// Role resolution + local-only policy
// ---------------------------------------------------------------------------

/**
 * The model route a role resolves to: per-role override ?? default.
 * Fail-closed when a hand-edited database disagrees with the consistency
 * rules the save path enforces.
 */
export function resolveModelRouteForRole(
  settings: ProviderSettings,
  role: ProviderRole,
): ModelRoute {
  const override = settings.roleOverrides[role];
  const alias = override ?? settings.defaultModel;
  const model = settings.models.find((candidate) => candidate.alias === alias);
  if (model === undefined) {
    throw invalidSettingsError(`resolved model for ${role} is not a configured alias: ${alias}`);
  }
  return model;
}

/** The resolved model alias for a role (override ?? default). */
export function resolveModelForRole(settings: ProviderSettings, role: ProviderRole): string {
  return resolveModelRouteForRole(settings, role).alias;
}

export interface LocalOnlyEvaluation {
  allowed: boolean;
  alias: string;
  classification: RouteClassification;
  /** Why routing is denied (present when allowed === false). */
  reason?: string;
}

/**
 * F5-3 slice 3 (route-targeted fallback): the configured model route for
 * an EXPLICIT alias, or undefined when the settings no longer offer it.
 * The fallback re-dispatch targets the schedule's recorded alternative —
 * this is the lookup its policy recheck (and the claim/call backstops)
 * perform; an alias the settings dropped is NOT found (impermissible —
 * never re-targeted onto another route).
 */
export function findModelRoute(settings: ProviderSettings, alias: string): ModelRoute | undefined {
  return settings.models.find((model) => model.alias === alias);
}

/**
 * Local-only routing policy for an EXPLICIT model route: the alias must
 * be classified `local` AND operator-confirmed; unknown/cloud are
 * prohibited (spec). The caller turns a denial into a typed refusal.
 * The role-based evaluation below resolves the role route and defers to
 * this same check (one policy, two entry points).
 */
export function evaluateLocalOnlyModel(model: ModelRoute): LocalOnlyEvaluation {
  if (model.classification !== 'local') {
    return {
      allowed: false,
      alias: model.alias,
      classification: model.classification,
      reason: `alias ${model.alias} is classified ${model.classification}; local-only routing requires a local alias`,
    };
  }
  if (!model.operatorConfirmedLocal) {
    return {
      allowed: false,
      alias: model.alias,
      classification: model.classification,
      reason: `alias ${model.alias} lacks operator confirmation of local routing`,
    };
  }
  return { allowed: true, alias: model.alias, classification: model.classification };
}

/**
 * Local-only routing policy: the resolved alias must be classified
 * `local` AND operator-confirmed; unknown/cloud are prohibited (spec).
 * The caller turns a denial into localOnlyDenialError (typed 403).
 */
export function evaluateLocalOnlyRoute(
  settings: ProviderSettings,
  role: ProviderRole,
): LocalOnlyEvaluation {
  return evaluateLocalOnlyModel(resolveModelRouteForRole(settings, role));
}
