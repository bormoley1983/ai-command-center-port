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
 * The probe route (reachability/auth/capability against the endpoint)
 * lands with F3.2 together with the deterministic HTTP fake.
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
  saveProviderSettings,
  validateEndpointUrl,
  MAX_ENDPOINT_LENGTH,
  MAX_MODEL_ALIAS_LENGTH,
  MAX_MODELS,
  MAX_REVIEWER_ALTERNATIVES,
} from '../provider/settings.js';
import { invalidEndpointError, invalidSettingsError } from '../provider/errors.js';

export interface ProviderRoutesOptions {
  db: AppDatabase;
  /** Injectable session clock (tests). */
  sessionDeps?: SessionDeps;
  /** Injectable mutation clock (tests). */
  now?: () => Date;
  /** Injectable endpoint validation deps (tests control localhost DNS). */
  endpointDeps?: import('../provider/settings.js').EndpointDeps;
}

interface SettingsPutBody {
  endpoint: string;
  defaultModel: string;
  models: Array<{ alias: string; classification: string; operatorConfirmedLocal: boolean }>;
  roleOverrides: Record<string, string>;
  reviewerAlternatives: string[];
  expectedRevision: number;
}

/** The `x-csrf-token` header as a string (arrays/missing -> undefined). */
function csrfHeader(request: FastifyRequest): string | undefined {
  const value = request.headers[CSRF_HEADER_NAME];
  return typeof value === 'string' ? value : undefined;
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
      });
      if (!parsed.ok) {
        throw invalidSettingsError(parsed.reason);
      }

      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'provider.settings.update',
          intent: {
            endpoint: parsed.value.endpoint,
            defaultModel: parsed.value.defaultModel,
            models: parsed.value.models,
            roleOverrides: parsed.value.roleOverrides,
            reviewerAlternatives: parsed.value.reviewerAlternatives,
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
}
