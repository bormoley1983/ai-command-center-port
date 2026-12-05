/**
 * Error-envelope mapping unit tests (F0 review item 6).
 *
 * The common error handler maps expected client errors and unexpected
 * server errors to the shared envelope; these tests pin the mapping
 * rules (normalized codes, safe 5xx messages, retryability).
 */
import { describe, it, expect } from 'vitest';
import { mapErrorToEnvelope } from '../../src/server/errors.js';

describe('mapErrorToEnvelope', () => {
  it('maps unexpected errors to a generic retryable 500', () => {
    expect(mapErrorToEnvelope(new Error('db connection exploded'))).toEqual({
      statusCode: 500,
      code: 'server_error',
      message: 'Server error',
      retryable: true,
    });
  });

  it('does not leak internal messages on 5xx', () => {
    const mapping = mapErrorToEnvelope(
      Object.assign(new Error('secret internals'), { statusCode: 503 }),
    );
    expect(mapping.statusCode).toBe(503);
    expect(mapping.code).toBe('server_error');
    expect(mapping.message).not.toContain('secret');
    expect(mapping.retryable).toBe(true);
  });

  it.each([
    [400, 'bad_request'],
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [405, 'method_not_allowed'],
    [409, 'conflict'],
    [415, 'unsupported_media_type'],
    [422, 'unprocessable'],
    [429, 'too_many_requests'],
  ])('maps %i to the %s envelope code', (statusCode, code) => {
    const mapping = mapErrorToEnvelope(Object.assign(new Error('client fault'), { statusCode }));
    expect(mapping).toEqual({
      statusCode,
      code,
      message: 'client fault',
      retryable: false,
    });
  });

  it('falls back to client_error for unmapped 4xx', () => {
    const mapping = mapErrorToEnvelope(Object.assign(new Error('teapot'), { statusCode: 418 }));
    expect(mapping.statusCode).toBe(418);
    expect(mapping.code).toBe('client_error');
    expect(mapping.retryable).toBe(false);
  });

  it('handles non-object throws and missing/invalid status codes', () => {
    expect(mapErrorToEnvelope(null).statusCode).toBe(500);
    expect(mapErrorToEnvelope('string error').statusCode).toBe(500);
    expect(
      mapErrorToEnvelope(Object.assign(new Error('x'), { statusCode: 'nope' })).statusCode,
    ).toBe(500);
    // Statuses below 400 are not client errors; treat as unexpected.
    expect(mapErrorToEnvelope(Object.assign(new Error('x'), { statusCode: 200 })).statusCode).toBe(
      500,
    );
  });

  it('uses a fallback message when the error has none', () => {
    expect(mapErrorToEnvelope({ statusCode: 400 }).message).toBe('Client error');
    expect(mapErrorToEnvelope({ statusCode: 400, message: '' }).message).toBe('Client error');
  });

  it('rejects non-integer status codes', () => {
    expect(
      mapErrorToEnvelope(Object.assign(new Error('x'), { statusCode: 400.5 })).statusCode,
    ).toBe(500);
  });
});
