/**
 * Output redaction + frame bounds (M1-1a). Raw provider output is
 * kept private: only allowlisted, redacted payloads reach normalized
 * events. Redaction runs over the joined frame stream so a secret
 * split across frame boundaries is still caught, and the truncation
 * marker counts toward the frame bound.
 */

export const MAX_FRAME_LENGTH = 4096;

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._-]+/gi,
  /(api[-_]?key|access[-_]?token|token|secret|password)\s*[:=]\s*\S+/gi,
  /\b(?:sk|ghp|gho|AKIA)[-_][A-Za-z0-9_-]{8,}\b/g,
  /"((?:api[-_]?key|access[-_]?token|token|secret|password))"\s*:\s*"[^"]*"/gi,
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
 * Redact a stream of frames, holding back each frame's trailing
 * non-whitespace token so a secret split across boundaries is seen
 * whole when the next frame arrives, then bounding each frame.
 */
export function redactFrameStream(frames: string[]): string[] {
  const out: string[] = [];
  let pending = '';
  const flush = (text: string): void => {
    if (text) {
      out.push(boundFrame(text));
    }
  };
  for (const frame of frames) {
    pending += frame;
    const lastWord = pending.trimEnd().match(/\S+$/);
    const danglingKeyword =
      lastWord !== null &&
      (/^(bearer|api[-_]?key|access[-_]?token|token|secret|password)$/i.test(lastWord[0]) ||
        /[:=]$/.test(lastWord[0]));
    if (/\s$/.test(pending) && !danglingKeyword) {
      flush(redactSecrets(pending));
      pending = '';
    } else if (/\s$/.test(pending) && danglingKeyword) {
      // Hold a trailing keyword (or `key=`): its secret value may
      // arrive in the next frame, so do not release it yet.
      const safe = pending.slice(0, lastWord!.index);
      if (safe) {
        flush(redactSecrets(safe));
      }
      pending = pending.slice(lastWord!.index);
    } else {
      // Hold the trailing token: it may continue in the next frame.
      const trailing = pending.match(/\S+$/)!;
      let safe = pending.slice(0, trailing.index);
      let held = trailing[0];
      // Also hold a preceding keyword word (Bearer, token, …) whose
      // value may be the held token.
      const before = safe.match(/\S+\s+$/);
      if (
        before &&
        /^(bearer|api[-_]?key|access[-_]?token|token|secret|password)$/i.test(before[0].trim())
      ) {
        held = before[0].trim() + ' ' + held;
        safe = safe.slice(0, before.index);
      }
      if (safe) {
        flush(redactSecrets(safe));
        pending = held;
      }
    }
  }
  flush(redactSecrets(pending));
  return out;
}
