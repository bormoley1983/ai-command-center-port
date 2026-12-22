/**
 * Provider routes (F3): the versioned JSON surface for LiteLLM endpoint
 * configuration.
 *
 * Contract (technical specification, routes): "Expose versioned JSON
 * routes under /api/v1 for session, projects/cards, provider
 * settings/probe, ... Mutations carry an idempotency key and an expected
 * revision. A duplicate key with identical intent returns the original
 * result, and conflicting reuse or stale approval returns a typed 409."
 *
 * Guards (F1 machinery, reused — same shape as the board routes):
 * - every route runs behind `requireSession` (typed 401 without a valid
 *   session cookie);
 * - the PUT mutation is CSRF-gated (double-submit) and requires an
 *   `idempotency-key` header; the settings revision acts as the expected
 *   revision (stale writes get a typed 409).
 *
 * Credential isolation: the endpoint credential (environment-sourced) is
 * NEVER included in any response — GET exposes a presence boolean only
 * (`hasApiKey`), and error messages carry the validation reason, never
 * the credential (spec: "keep credentials out of ... visible errors").
 *
 * The probe route (POST /api/v1/provider/probe) runs the F3.2 capability
 * probe against the stored settings: reachability, authentication,
 * model availability and structured-output/tool-call capability, with
 * per-role gates (including local-only eligibility). It is CSRF-gated
 * but stateless — no idempotency key (repeated probes are harmless).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfToken } from '../auth/csrf.js';
import { csrfFailedError } from '../auth/errors.js';
import type { SessionDeps } from '../auth/sessions.js';
import { requireSession } from './auth.js';
import { runIdempotent } from '../board/idempotency.js';
import {
  litellmApiKeyFromEnv,
  loadProviderSettings,
  parseProviderSettingsInput,
  providerRetryConfigSchema,
  resolveModelRouteForRole,
  saveProviderSettings,
  validateEndpointUrl,
  MAX_ENDPOINT_LENGTH,
  MAX_MODEL_ALIAS_LENGTH,
  MAX_MODELS,
  MAX_REVIEWER_ALTERNATIVES,
} from '../provider/settings.js';
import { providerAvailabilityReport } from '../provider/cli/selection.js';
import type { CliProbeState, CliProviderId } from '../provider/cli/capability.js';
import { probeProvider } from '../provider/probe.js';
import {
  invalidEndpointError,
  invalidSettingsError,
  providerNotConfiguredError,
} from '../provider/errors.js';

export interface ProviderRoutesOptions {
  db: AppDatabase;
  /** Injectable session clock (tests). */
  sessionDeps?: SessionDeps;
  /** Injectable mutation clock (tests). */
  now?: () => Date;
  /** Injectable endpoint validation deps (tests control localhost DNS). */
  endpointDeps?: import('../provider/settings.js').EndpointDeps;
  /** Injectable probe deps (tests inject fetch/timeout/clock). */
  probeDeps?: import('../provider/probe.js').ProbeDeps;
  /** Injectable external-CLI probe states (tests inject fixture states). */
  cliProbes?: () => Promise<Partial<Record<CliProviderId, CliProbeState>>>;
}

interface SettingsPutBody {
  endpoint: string;
  defaultModel: string;
  models: Array<{ alias: string; classification: string; operatorConfirmedLocal: boolean }>;
  roleOverrides: Record<string, string>;
  reviewerAlternatives: string[];
  /**
   * F5 remediation slice 3 (finding 3): the optional operator retry timing
   * (ADR 0008 configurable window). Absent = the stored timing is cleared
   * (the whole document is replaced; the consumers resolve the ADR 0008
   * defaults). The JSON-schema body check is the structural gate; the zod
   * schema + normalize in the settings module are the semantic gates.
   */
  retryConfig?: { retryDelaysSeconds: number[]; fallbackDelaySeconds: number };
  expectedRevision: number;
}

/** The `x-csrf-token` header as a string (arrays/missing -> undefined). */
function csrfHeader(request: FastifyRequest): string | undefined {
  const value = request.headers[CSRF_HEADER_NAME];
  return typeof value === 'string' ? value : undefined;
}

/**
 * F5 remediation slice-3 review round-1 (finding 1): fastify's ajv VALIDATES
 * AND MUTATES the HTTP body BEFORE the zod schema sees it — numeric-string
 * coercion can turn null/false/true into 0/0/1 and additional-property
 * removal silently discards misspelled keys. A malformed `retryConfig` could
 * therefore be persisted in a coerced form (an immediately-due retry) or its
 * misspelling silently dropped. This preValidation hook runs AFTER body
 * parsing but BEFORE ajv coercion/stripping: the RAW `retryConfig` is
 * validated against its strict shape, so a malformed timing is refused with
 * the typed 400 — never normalized into something persistable.
 */
async function assertRawRetryConfigShape(request: FastifyRequest): Promise<void> {
  const body = request.body as { retryConfig?: unknown } | undefined;
  if (body?.retryConfig === undefined) {
    return;
  }
  const parsed = providerRetryConfigSchema.safeParse(body.retryConfig);
  if (!parsed.success) {
    throw invalidSettingsError(
      parsed.error.issues
        .map((issue) => `retryConfig.${issue.path.join('.') || '0'} ${issue.message}`)
        .join('; '),
    );
  }
}

/** The `idempotency-key` header as a string (arrays/missing -> undefined). */
function idempotencyKeyHeader(request: FastifyRequest): string | undefined {
  const value = request.headers['idempotency-key'];
  return typeof value === 'string' ? value : undefined;
}

export async function providerRoutes(
  server: FastifyInstance,
  opts: ProviderRoutesOptions,
): Promise<void> {
  const { db } = opts;
  const sessionDeps: SessionDeps = opts.sessionDeps ?? {};
  const guard = requireSession(db, sessionDeps);

  // --- GET /api/v1/provider/settings: current settings + credential presence
  server.get('/api/v1/provider/settings', { preHandler: guard }, async () => {
    return {
      settings: loadProviderSettings(db),
      // Presence only — the credential value never leaves the process
      // boundary (spec: credentials stay out of visible errors/responses).
      hasApiKey: litellmApiKeyFromEnv() !== undefined,
    };
  });

  // --- PUT /api/v1/provider/settings: configure (idempotent + revisioned)
  server.put<{ Body: SettingsPutBody }>(
    '/api/v1/provider/settings',
    {
      // Slice-3 review round-1 (finding 1): the RAW retryConfig shape gate
      // runs BEFORE fastify's ajv coercion/stripping mutates the body.
      preValidation: [assertRawRetryConfigShape],
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: [
            'endpoint',
            'defaultModel',
            'models',
            'roleOverrides',
            'reviewerAlternatives',
            'expectedRevision',
          ] as const,
          additionalProperties: false,
          properties: {
            endpoint: { type: 'string', minLength: 1, maxLength: MAX_ENDPOINT_LENGTH },
            defaultModel: { type: 'string', minLength: 1, maxLength: MAX_MODEL_ALIAS_LENGTH },
            models: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_MODELS,
              items: {
                type: 'object' as const,
                required: ['alias', 'classification', 'operatorConfirmedLocal'] as const,
                additionalProperties: false,
                properties: {
                  alias: { type: 'string', minLength: 1, maxLength: MAX_MODEL_ALIAS_LENGTH },
                  classification: { type: 'string', enum: ['local', 'cloud', 'unknown'] },
                  operatorConfirmedLocal: { type: 'boolean' },
                },
              },
            },
            roleOverrides: {
              type: 'object' as const,
              additionalProperties: false,
              properties: {
                coordinator: { type: 'string', minLength: 1, maxLength: MAX_MODEL_ALIAS_LENGTH },
                worker: { type: 'string', minLength: 1, maxLength: MAX_MODEL_ALIAS_LENGTH },
                reviewer: { type: 'string', minLength: 1, maxLength: MAX_MODEL_ALIAS_LENGTH },
              },
            },
            reviewerAlternatives: {
              type: 'array',
              maxItems: MAX_REVIEWER_ALTERNATIVES,
              items: { type: 'string', minLength: 1, maxLength: MAX_MODEL_ALIAS_LENGTH },
            },
            // F5 remediation slice 3 (finding 3): the optional retry timing
            // (structural check; the semantic window rules live in the
            // settings module's zod schema + normalizeOutageConfig).
            retryConfig: {
              type: 'object' as const,
              required: ['retryDelaysSeconds', 'fallbackDelaySeconds'] as const,
              additionalProperties: false,
              properties: {
                retryDelaysSeconds: {
                  type: 'array' as const,
                  minItems: 1,
                  items: { type: 'number' as const, minimum: 0 },
                },
                fallbackDelaySeconds: { type: 'number' as const, minimum: 0 },
              },
            },
            expectedRevision: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      if (!verifyCsrfToken(csrfHeader(request), request.cookies[CSRF_COOKIE_NAME])) {
        throw csrfFailedError();
      }
      const key = idempotencyKeyHeader(request) ?? '';
      const body = request.body;

      // Transport validation first (async DNS for localhost); an invalid
      // endpoint never binds the idempotency key (nothing applied).
      const endpoint = await validateEndpointUrl(body.endpoint, opts.endpointDeps);
      if (!endpoint.ok) {
        throw invalidEndpointError(endpoint.reason);
      }

      // Schema + consistency validation (pure, sync).
      const parsed = parseProviderSettingsInput({
        endpoint: endpoint.normalized,
        defaultModel: body.defaultModel,
        models: body.models,
        roleOverrides: body.roleOverrides,
        reviewerAlternatives: body.reviewerAlternatives,
        ...(body.retryConfig === undefined ? {} : { retryConfig: body.retryConfig }),
      });
      if (!parsed.ok) {
        throw invalidSettingsError(parsed.reason);
      }

      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'provider.settings.update',
          // F5 remediation slice 3 (finding 3): the retry timing is part of
          // the idempotency-bound intent — two saves of the same key with
          // DIFFERENT timing are different operations (never a silent
          // "duplicate" replay of the first).
          intent: {
            endpoint: parsed.value.endpoint,
            defaultModel: parsed.value.defaultModel,
            models: parsed.value.models,
            roleOverrides: parsed.value.roleOverrides,
            reviewerAlternatives: parsed.value.reviewerAlternatives,
            ...(parsed.value.retryConfig === undefined
              ? {}
              : { retryConfig: parsed.value.retryConfig }),
            expectedRevision: body.expectedRevision,
          },
          apply: () =>
            saveProviderSettings(db, parsed.value, body.expectedRevision, { now: opts.now }),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ settings: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- GET /api/v1/provider/availability: CLI + LiteLLM status surface ---
  // Session-guarded, read-only. External providers report 'unprobed'
  // until an injected/real probe supplies evidence; LiteLLM availability
  // comes from stored settings, with the model route claim taken from
  // settings metadata (never inferred from transport location).
  server.get('/api/v1/provider/availability', { preHandler: guard }, async () => {
    const settings = loadProviderSettings(db);
    const probes = opts.cliProbes ? await opts.cliProbes() : {};
    let routeClassification:
      ReturnType<typeof resolveModelRouteForRole>['classification'] | undefined;
    if (settings !== null) {
      try {
        routeClassification = resolveModelRouteForRole(settings, 'worker').classification;
      } catch {
        routeClassification = undefined;
      }
    }
    return providerAvailabilityReport({
      probes,
      ...(settings === null ? {} : { litellmEndpoint: settings.endpoint, routeClassification }),
    });
  });

  // --- POST /api/v1/provider/probe: capability probe (stateless) --------
  // CSRF-gated like every state-touching POST (a cross-site request must
  // not be able to force outbound calls), but WITHOUT an idempotency
  // key: the probe writes no state and repeated probes are harmless, so
  // there is nothing for a key to bind (documented deviation from the
  // mutation contract's key requirement).
  server.post(
    '/api/v1/provider/probe',
    { preHandler: guard },
    async (_request, reply: FastifyReply) => {
      if (!verifyCsrfToken(csrfHeader(_request), _request.cookies[CSRF_COOKIE_NAME])) {
        throw csrfFailedError();
      }
      const settings = loadProviderSettings(db);
      if (settings === null) {
        throw providerNotConfiguredError();
      }
      const report = await probeProvider(settings, {
        ...(opts.now === undefined ? {} : { now: opts.now }),
        ...(opts.probeDeps ?? {}),
      });
      return reply.code(200).send(report);
    },
  );
}
