import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_LIMITS,
  attachmentBrief,
  checkSubmissionCeilings,
  sniffAttachment,
  validateAttachment,
} from '../../src/server/attachments/validate.js';

const png = (w = 2, h = 3): Uint8Array => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};
const jpeg = (w = 640, h = 480): Uint8Array => {
  const b = new Uint8Array(24);
  b.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8]);
  new DataView(b.buffer).setUint16(7, h);
  new DataView(b.buffer).setUint16(9, w);
  return b;
};

describe('attachment validation', () => {
  it('sniffs PNG/JPEG by magic bytes, not declared type', () => {
    expect(sniffAttachment(png(), 'image/jpeg')).toMatchObject({
      kind: 'image',
      mediaType: 'image/png',
      width: 2,
      height: 3,
    });
    expect(sniffAttachment(jpeg(), 'text/plain')).toMatchObject({
      kind: 'image',
      mediaType: 'image/jpeg',
      width: 640,
      height: 480,
    });
    expect(sniffAttachment(new TextEncoder().encode('hello'), 'image/png')).toMatchObject({
      kind: 'text',
      mediaType: 'text/plain',
    });
    expect(
      sniffAttachment(new Uint8Array([0x25, 0x50, 0x44, 0x46]), 'application/pdf'),
    ).toMatchObject({ kind: 'unknown' });
    expect(sniffAttachment(new Uint8Array([0, 1, 2]), 'application/octet-stream')).toMatchObject({
      kind: 'unknown',
    });
    expect(sniffAttachment(new Uint8Array([]), 'text/plain')).toMatchObject({ kind: 'unknown' });
  });
  it('rejects oversized, executable and active-markup content with reduction guidance', () => {
    const big = new Uint8Array(ATTACHMENT_LIMITS.maxBytesPerFile + 1);
    expect(() => validateAttachment('big.txt', big)).toThrow(/Reduce/);
    expect(() => validateAttachment('run.exe', new Uint8Array([0x4d, 0x5a]))).toThrow(
      /not a supported/,
    );
    expect(() =>
      validateAttachment('page.html', new TextEncoder().encode('<script>alert(1)</script>')),
    ).toThrow(/not accepted/);
    expect(() => validateAttachment('a.zip', new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toThrow(
      /not a supported/,
    );
    expect(() => validateAttachment('huge.png', png(100000, 100000))).toThrow(/decoded-pixel/);
    expect(() => validateAttachment('', new TextEncoder().encode('x'))).toThrow(/name/);
  });
  it('accepts unknown formats as stored-but-not-inline-previewable', () => {
    const v = validateAttachment('data.bin', new Uint8Array([1, 2, 3]), 'application/octet-stream');
    expect(v).toMatchObject({ kind: 'unknown', inlinePreview: false, stored: true });
    expect(validateAttachment('a.txt', new TextEncoder().encode('hi'))).toMatchObject({
      inlinePreview: true,
    });
  });
  it('enforces submission ceilings and builds attachment-only brief', () => {
    const items = Array.from({ length: 9 }, () => ({ size: 1 }));
    expect(() => checkSubmissionCeilings(items)).toThrow(/eight/);
    expect(() => checkSubmissionCeilings([{ size: 26 * 1024 * 1024 }])).toThrow(/25 MiB/);
    expect(attachmentBrief(['a.png', 'b.txt'])).toContain('confirm what should be analyzed');
    expect(attachmentBrief(['a.png', 'b.txt'])).toContain('a.png');
  });
});
