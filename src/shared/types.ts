// Shared types for AI Command Center Port
//
// Response envelopes here are the server/client contract. Error responses
// must go through src/server/errors.ts (sendError) so the shape stays
// consistent with the technical spec: a code, a user-facing message, a
// correlation ID and retryability.

export interface HealthResponse {
  status: 'ok' | 'degraded' | 'error';
  timestamp: string;
  version: string;
}

export interface ApiInfo {
  name: string;
  version: string;
  apiVersion: string;
}

export interface ErrorResponse {
  /** Stable machine-readable code (e.g. "invalid_host", "not_found"). */
  code: string;
  /** Human-readable message; safe to show to the user. */
  message: string;
  /** Unique id for this error occurrence; quote it when reporting problems. */
  correlationId: string;
  /** Whether retrying the same request unchanged could succeed. */
  retryable: boolean;
}

export interface PaginatedResponse<T> {
  data: T[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

// Placeholder types for F0 bootstrap - will be expanded in F1-F6
export type SessionToken = string;
export type ProjectId = string;
export type CardId = string;
export type RunId = string;
