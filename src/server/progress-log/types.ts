/**
 * F5-6 slice 2 — progress-log projection types (ADR 0011).
 *
 * The log is a PROJECTION of authoritative database state: an allowlist
 * of concise entries, never a verbatim copy of payloads. Sanitization is
 * by construction — only the fields defined here are ever written, so
 * secrets / full transcripts / model-controlled text cannot reach the log.
 */

/** The disclosing first line (service-generated bookkeeping, not authority). */
export interface ProgressLogHeader {
  kind: 'header';
  disclosed: true;
  generator: string;
  projection_version: number;
  generated_at: string;
  authority: string;
  format_version: number;
}

export type ProgressLogEntryKind =
  'run_transition' | 'task_event' | 'retention_event' | 'projection_replacement';

/** An allowlist entry — only these fields are ever serialized. */
export interface ProgressLogEntry {
  seq: number;
  ts: string;
  kind: ProgressLogEntryKind;
  summary: string;
  run_id: number | null;
  projection_revision: number;
}

export interface BuildProgressLogResult {
  header: ProgressLogHeader;
  entries: ProgressLogEntry[];
}

export interface PublishProgressLogResult {
  path: string;
  entries: number;
  projection_revision: number;
  replaced: boolean;
}

export interface EnsureGitExcludeResult {
  status: 'written' | 'already-present' | 'non-git' | 'refused';
  reason?: string;
  path?: string;
}

/** A typed, surfaced progress-log failure (never silent). */
export class ProgressLogError extends Error {
  public readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProgressLogError';
    this.code = code;
  }
}

export const LOG_FILE_NAME = '.ai-progress.log';
export const FORMAT_VERSION = 1;
export const PROJECTION_VERSION = 1;
