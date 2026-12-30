/** P08 D3c attachment validation: magic-byte sniffing, ceilings, guidance.
 *  Declared MIME / file name are display metadata only; real type and size
 *  are rechecked from bytes. Unknown formats are stored but never offered
 *  for inline preview (PDF viewer is a later, separately reviewed slice). */
import { ConversationError } from '../conversation/errors.js';

export const ATTACHMENT_LIMITS = {
  maxFiles: 8,
  maxBytesPerFile: 10 * 1024 * 1024,
  maxBytesTotal: 25 * 1024 * 1024,
  maxDecodedPixels: 40_000_000,
  maxExtractChars: 200_000,
} as const;

export type AttachmentKind = 'text' | 'image' | 'unknown';
export interface Sniffed {
  kind: AttachmentKind;
  mediaType: string;
  width?: number;
  height?: number;
}
export interface ValidatedAttachment extends Sniffed {
  displayName: string;
  size: number;
  inlinePreview: boolean;
  stored: true;
}

function bad(msg: string): never {
  throw new ConversationError(413, msg);
}
function unsupported(msg: string): never {
  throw new ConversationError(400, msg);
}

export function sniffAttachment(bytes: Uint8Array, _declared?: string): Sniffed {
  if (bytes.length === 0) {
    return { kind: 'unknown', mediaType: 'application/octet-stream' };
  }
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      kind: 'image',
      mediaType: 'image/png',
      width: v.getUint32(16),
      height: v.getUint32(20),
    };
  }
  if (bytes.length >= 11 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    // SOF0/SOF2: FF C0/C2, length(2), precision(1), height(2), width(2)
    if (bytes[3] === 0xc0 || bytes[3] === 0xc2) {
      const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return {
        kind: 'image',
        mediaType: 'image/jpeg',
        height: v.getUint16(7),
        width: v.getUint16(9),
      };
    }
    return { kind: 'image', mediaType: 'image/jpeg' };
  }
  // Plain text: valid UTF-8 (or ASCII) with no control bytes other than
  // tab/newline/carriage return, and no active markup.
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const isCleanText =
      !text.includes('\0') &&
      !text.startsWith('%PDF') &&
      Array.from(text).every((ch) => {
        const code = ch.codePointAt(0) ?? 0;
        return (code >= 0x20 && code !== 0x7f) || ch === '\t' || ch === '\n' || ch === '\r';
      });
    if (isCleanText) {
      return { kind: 'text', mediaType: 'text/plain' };
    }
  } catch {
    /* fall through to unknown */
  }
  return { kind: 'unknown', mediaType: 'application/octet-stream' };
}

export function validateAttachment(
  displayName: string,
  bytes: Uint8Array,
  declaredMediaType?: string,
): ValidatedAttachment {
  const name = displayName.trim();
  if (name === '' || name.length > 255 || /[/\\]/.test(name)) {
    unsupported('Attachment name must be a non-empty display name of at most 255 characters.');
  }
  if (bytes.length > ATTACHMENT_LIMITS.maxBytesPerFile) {
    bad(
      `${name} is ${String(bytes.length)} bytes, over the 10 MiB per-file limit. Reduce it: remove or split the file, or compress an image before attaching.`,
    );
  }
  const sniffed = sniffAttachment(bytes, declaredMediaType);
  // Executables, archives and active markup are never in the initial allowlist.
  if (
    bytes.length >= 2 &&
    ((bytes[0] === 0x4d && bytes[1] === 0x5a) || // MZ executable
      (bytes[0] === 0x50 && bytes[1] === 0x4b) || // ZIP/archive
      (bytes[0] === 0x7f && bytes[1] === 0x45)) // ELF
  ) {
    unsupported(
      `${name} is not a supported attachment format. Executables and archives are not accepted.`,
    );
  }
  if (
    sniffed.kind === 'text' &&
    /^\s*<(script|html|!doctype|svg|iframe)/i.test(new TextDecoder().decode(bytes.slice(0, 256)))
  ) {
    unsupported(
      `${name} looks like active markup, which is not accepted. Attach a plain-text file instead.`,
    );
  }
  if (sniffed.kind === 'image' && sniffed.width !== undefined && sniffed.height !== undefined) {
    if (sniffed.width * sniffed.height > ATTACHMENT_LIMITS.maxDecodedPixels) {
      bad(
        `${name} decodes to ${String(sniffed.width * sniffed.height)} pixels, over the decoded-pixel limit. Reduce it: downscale the image before attaching.`,
      );
    }
  }
  return {
    ...sniffed,
    displayName: name,
    size: bytes.length,
    inlinePreview: sniffed.kind === 'text' || sniffed.kind === 'image',
    stored: true,
  };
}

export function checkSubmissionCeilings(items: readonly { size: number }[]): void {
  if (items.length > ATTACHMENT_LIMITS.maxFiles) {
    bad(
      `Submission has ${String(items.length)} files, over the eight-file limit. Reduce it: remove ${String(items.length - ATTACHMENT_LIMITS.maxFiles)} file(s) and resend.`,
    );
  }
  const total = items.reduce((sum, i) => sum + i.size, 0);
  if (total > ATTACHMENT_LIMITS.maxBytesTotal) {
    bad(
      `Submission is ${String(total)} bytes, over the 25 MiB total limit. Reduce it: remove or shrink the largest file(s) and resend.`,
    );
  }
}

/** Synthetic brief for an attachment-only submission: never silently treat
 *  an attachment as an instruction; ask the operator to confirm intent. */
export function attachmentBrief(names: readonly string[]): string {
  return (
    '[Attachment-only brief] No message text was provided. Please confirm what should be analyzed ' +
    `from the attached file(s): ${names.join(', ')}.`
  );
}
