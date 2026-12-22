import { describe, expect, it } from 'vitest';
import {
  emptyDiagnostics,
  parseFrame,
  recordParam,
  stringParam,
} from '../../src/server/provider/cli/codex-frames.js';

describe('codex frame parser', () => {
  it('parses responses, requests and notifications', () => {
    const d = emptyDiagnostics();
    expect(
      parseFrame(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { ok: true } }), d),
    ).toMatchObject({ kind: 'response', id: 3 });
    expect(
      parseFrame(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'abc',
          method: 'item/commandExecution/requestApproval',
          params: { cwd: '/ws' },
        }),
        d,
      ),
    ).toMatchObject({
      kind: 'request',
      id: 'abc',
      method: 'item/commandExecution/requestApproval',
    });
    expect(
      parseFrame(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'thread/started',
          params: { thread: { id: 't-1' } },
        }),
        d,
      ),
    ).toMatchObject({ kind: 'notification', method: 'thread/started' });
    expect(d).toEqual(emptyDiagnostics());
  });

  it('rejects malformed, unknown and oversized frames', () => {
    const d = emptyDiagnostics();
    expect(parseFrame('{not json', d)).toBeUndefined();
    expect(parseFrame(JSON.stringify({ foo: 1 }), d)).toBeUndefined();
    expect(parseFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 42 }), d)).toBeUndefined();
    expect(d.malformedFrames).toBe(3);
    // Unknown notification methods are counted by the adapter
    // dispatcher, not the parser.
    expect(d.unknownMethods).toBe(0);
    expect(parseFrame('x'.repeat(100), d, 50)).toBeUndefined();
    expect(d.oversizedFrames).toBe(1);
  });

  it('helpers extract typed params', () => {
    const params = { thread: { id: 't-1' }, name: 'x' };
    expect(stringParam(params, 'name')).toBe('x');
    expect(stringParam(params, 'missing')).toBeUndefined();
    expect(recordParam(params, 'thread')).toEqual({ id: 't-1' });
    expect(recordParam(params, 'name')).toBeUndefined();
  });
});

describe('codex frame parser error shapes', () => {
  it('parses JSON-RPC error responses and rejects malformed error shapes', () => {
    const diagnostics = emptyDiagnostics();
    expect(
      parseFrame(
        JSON.stringify({ id: 2, error: { code: -32601, message: 'unknown method' } }),
        diagnostics,
      ),
    ).toEqual({
      kind: 'response',
      id: 2,
      error: { code: -32601, message: 'unknown method' },
    });
    expect(
      parseFrame(JSON.stringify({ id: 2, error: { code: 'x', message: 'bad' } }), diagnostics),
    ).toBeUndefined();
    expect(parseFrame(JSON.stringify({ id: 2, error: 'nope' }), diagnostics)).toBeUndefined();
    expect(diagnostics.malformedFrames).toBe(2);
  });

  it('rejects invalid ids, non-object params and non-object JSON', () => {
    const diagnostics = emptyDiagnostics();
    expect(
      parseFrame(JSON.stringify({ id: true, method: 'thread/start' }), diagnostics),
    ).toBeUndefined();
    expect(
      parseFrame(JSON.stringify({ id: 1, method: 'thread/start', params: ['no'] }), diagnostics),
    ).toBeUndefined();
    expect(parseFrame(JSON.stringify({ id: 1, params: ['no'] }), diagnostics)).toBeUndefined();
    expect(
      parseFrame(JSON.stringify({ method: 'turn/started', params: 42 }), diagnostics),
    ).toBeUndefined();
    expect(parseFrame('[1,2]', diagnostics)).toBeUndefined();
    expect(parseFrame('{}', diagnostics)).toBeUndefined();
    expect(diagnostics.malformedFrames).toBe(6);
  });
});
