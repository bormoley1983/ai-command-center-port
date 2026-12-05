// Shared types for AI Command Center Port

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
  error: string;
  message: string;
  correlationId?: string;
  retryable?: boolean;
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
