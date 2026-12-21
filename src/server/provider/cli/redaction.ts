/**
 * Output redaction + frame bounds (M1-1a). Credentials and native
 * raw output must not escape redaction boundaries: frames are
 * length-bounded and secret-shaped tokens are masked before any
 * normalized event is produced.
 */

export const MAX_FRAME_LENGTH = 4096;

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._-]+/gi,
  /(api[-_]?key|access[-_]?token|token|secret|password)\s*[:=]\s*\S+/gi,
  /\b(?:sk|ghp|gho|AKIA)[-_][A-Za-z0-9_-]{8,}\b/g,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}

export function boundFrame(text: string): string {
  const redacted = redactSecrets(text);
  if (redacted.length <= MAX_FRAME_LENGTH) {
    return redacted;
  }
  return redacted.slice(0, MAX_FRAME_LENGTH) + '…[truncated]';
}
