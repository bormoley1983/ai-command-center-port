/**
 * Output redaction + frame bounds (M1-1a). Raw provider output is
 * kept private: only allowlisted, redacted payloads reach normalized
 * events. Redaction runs over the joined frame stream so a secret
 * split across frame boundaries is still caught, and the truncation
 * marker counts toward the frame bound.
 */

export const MAX_FRAME_LENGTH = 4096;

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+\S+/gi,
  /((?:api[-_]?key|access[-_]?token|token|secret|password))\s*[:=]\s*"(?:[^"\\]|\\.)*"/gi,
  /(api[-_]?key|access[-_]?token|token|secret|password)\s*[:=]\s*\S+/gi,
  /\b(?:sk|ghp|gho|AKIA)[-_][A-Za-z0-9_-]{8,}\b/g,
  /"((?:api[-_]?key|access[-_]?token|token|secret|password))"\s*:\s*"(?:[^"\\]|\\.)*"/gi,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (_match, name?: string) =>
      name ? `"${name}": "[REDACTED]"` : '[REDACTED]',
    );
  }
  return out;
}

export function boundFrame(text: string): string {
  const redacted = redactSecrets(text);
  if (redacted.length <= MAX_FRAME_LENGTH) {
    return redacted;
  }
  const marker = '…[truncated]';
  return redacted.slice(0, MAX_FRAME_LENGTH - marker.length) + marker;
}

/**
 * Redact a stream of frames. The whole stream is buffered and
 * redacted as one joined text before any output is released, so
 * redaction is invariant to frame splits: a secret split at any
 * boundary (inside a keyword, separator, or quoted value) is seen
 * whole. The result is bounded to MAX_FRAME_LENGTH.
 */
export function redactFrameStream(frames: string[]): string[] {
  const joined = frames.join('');
  return joined ? [boundFrame(joined)] : [];
}
