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
  /** R3: 'offline' when networking is interrupted. */
  networkMode: 'online' | 'offline';
  /** R3: explicit availability of cloud-dependent features. */
  cloudFeatures: Array<{
    feature: string;
    state: 'available' | 'unavailable';
    reason: string;
  }>;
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

// Domain id types. F0 placeholders, expanded with F2's board schema:
// projects/cards use INTEGER PRIMARY KEYs (see the board migrations);
// runs arrive with F3 (id space undecided — kept as a string alias).
export type SessionToken = string;
export type ProjectId = number;
export type CardId = number;
export type RunId = string;
