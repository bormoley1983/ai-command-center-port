/**
 * Codex app-server frame validation (M1-1b.2).
 *
 * Frames are JSON-RPC 2.0 objects on a JSONL transport. Every
 * frame is size- and type-checked before dispatch: oversized or
 * malformed frames are dropped as diagnostics and never reach the
 * adapter state machine. Valid frames keep their native identity
 * (id, threadId, turnId, itemId) so responses and notifications
 * can be correlated while interleaved.
 */

export const DEFAULT_MAX_FRAME_BYTES = 1_048_576;

export interface FrameDiagnostics {
  malformedFrames: number;
  oversizedFrames: number;
  unknownIds: number;
  duplicateRequestIds: number;
  mcpElicitationsDenied: number;
  unknownMethods: number;
  unknownServerRequests: number;
}

export function emptyDiagnostics(): FrameDiagnostics {
  return {
    malformedFrames: 0,
    oversizedFrames: 0,
    unknownIds: 0,
    duplicateRequestIds: 0,
    mcpElicitationsDenied: 0,
    unknownMethods: 0,
    unknownServerRequests: 0,
  };
}

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  kind: 'request';
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  kind: 'response';
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  kind: 'notification';
  method: string;
  params?: Record<string, unknown>;
}

export type JsonRpcFrame = JsonRpcRequest | JsonRpcResponse | JsonRpcNotification;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
  return typeof value === 'number' || typeof value === 'string';
}

/**
 * Parse and validate one raw line. Returns undefined (and bumps
 * the matching diagnostic counter) for oversized, malformed, or
 * wrongly-typed frames.
 */
export function parseFrame(
  raw: string,
  diagnostics: FrameDiagnostics,
  maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES,
): JsonRpcFrame | undefined {
  if (Buffer.byteLength(raw, 'utf8') > maxFrameBytes) {
    diagnostics.oversizedFrames += 1;
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    diagnostics.malformedFrames += 1;
    return undefined;
  }
  if (!isPlainObject(parsed)) {
    diagnostics.malformedFrames += 1;
    return undefined;
  }
  const hasId = 'id' in parsed;
  const hasMethod = 'method' in parsed;
  if (hasId && hasMethod) {
    if (!isValidId(parsed.id) || typeof parsed.method !== 'string') {
      diagnostics.malformedFrames += 1;
      return undefined;
    }
    if (parsed.params !== undefined && !isPlainObject(parsed.params)) {
      diagnostics.malformedFrames += 1;
      return undefined;
    }
    return {
      kind: 'request',
      id: parsed.id,
      method: parsed.method,
      params: parsed.params as Record<string, unknown> | undefined,
    };
  }
  if (hasId && !hasMethod) {
    if (!isValidId(parsed.id) || (!('result' in parsed) && !('error' in parsed))) {
      diagnostics.malformedFrames += 1;
      return undefined;
    }
    if (parsed.error !== undefined) {
      if (
        !isPlainObject(parsed.error) ||
        typeof parsed.error.code !== 'number' ||
        typeof parsed.error.message !== 'string'
      ) {
        diagnostics.malformedFrames += 1;
        return undefined;
      }
      return {
        kind: 'response',
        id: parsed.id,
        error: parsed.error as { code: number; message: string; data?: unknown },
      };
    }
    return { kind: 'response', id: parsed.id, result: parsed.result };
  }
  if (!hasId && hasMethod) {
    if (
      typeof parsed.method !== 'string' ||
      (parsed.params !== undefined && !isPlainObject(parsed.params))
    ) {
      diagnostics.malformedFrames += 1;
      return undefined;
    }
    return {
      kind: 'notification',
      method: parsed.method,
      params: parsed.params as Record<string, unknown> | undefined,
    };
  }
  diagnostics.malformedFrames += 1;
  return undefined;
}

/** Parse an id from a params object if it is a string. */
export function stringParam(
  params: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = params?.[key];
  return typeof value === 'string' ? value : undefined;
}

/** Extract a nested record (e.g. `turn` / `item`) from params. */
export function recordParam(
  params: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const value = params?.[key];
  return isPlainObject(value) ? value : undefined;
}
