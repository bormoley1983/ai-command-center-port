/**
 * Provider usage consumption (F3).
 *
 * Technical specification: "Consume usage per invocation when provided
 * and validate provider cost and currency before recording them."
 *
 * Contract:
 * - No usage object (provider reported none): `{ ok: true, usage:
 *   null }` — callers record "missing" rather than inventing numbers
 *   (the M0-10 dashboard shows missing data explicitly).
 * - A usage object must pass schema validation: non-negative integer
 *   token counts, a finite non-negative cost, an ISO-4217-style
 *   currency code, and a self-consistent total. An INVALID payload is
 *   refused (`ok: false`) — recording unvalidated provider numbers is
 *   exactly what the spec prohibits.
 * - Unknown extra fields are tolerated (providers add fields; the
 *   required shape is what gets recorded).
 */
import { z } from 'zod';

const usageSchema = z
  .object({
    prompt_tokens: z.number().int().min(0),
    completion_tokens: z.number().int().min(0),
    total_tokens: z.number().int().min(0).optional(),
    cost: z.number().min(0).finite().optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, 'currency must be a three-letter code (ISO 4217 style)')
      .optional(),
  })
  .passthrough();

export interface InvocationUsage {
  promptTokens: number;
  completionTokens: number;
  /** Null when the provider did not report a total. */
  totalTokens: number | null;
  /** Null when the provider did not report a cost. */
  cost: number | null;
  /** Null when the provider did not report a currency. */
  currency: string | null;
}

export type UsageParseResult =
  { ok: true; usage: InvocationUsage | null } | { ok: false; reason: string };

/**
 * Validate + normalize a completion response's `usage` field. `raw`
 * undefined/null means "not provided" (ok with null usage); anything
 * else must pass the schema AND the total-consistency check.
 */
export function parseInvocationUsage(raw: unknown): UsageParseResult {
  if (raw === undefined || raw === null) {
    return { ok: true, usage: null };
  }
  const parsed = usageSchema.safeParse(raw);
  if (!parsed.success) {
    const reason = parsed.error.issues
      .map((issue) => `${issue.path.join('.')} ${issue.message}`)
      .join('; ');
    return { ok: false, reason };
  }
  const value = parsed.data;
  if (
    value.total_tokens !== undefined &&
    value.total_tokens !== value.prompt_tokens + value.completion_tokens
  ) {
    return {
      ok: false,
      reason: `total_tokens ${String(value.total_tokens)} does not match prompt + completion`,
    };
  }
  return {
    ok: true,
    usage: {
      promptTokens: value.prompt_tokens,
      completionTokens: value.completion_tokens,
      totalTokens: value.total_tokens ?? null,
      cost: value.cost ?? null,
      currency: value.currency ?? null,
    },
  };
}
