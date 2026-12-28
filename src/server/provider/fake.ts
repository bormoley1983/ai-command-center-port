/**
 * Deterministic LiteLLM HTTP test double (F3).
 *
 * The release package ships a "provider test double" (first-deliverable
 * pack README: "the app, a synthetic demo project and provider test
 * double"), and M0-03's exit evidence runs against a "deterministic
 * fake". This module is that fake: a REAL in-process HTTP server
 * speaking the subset of the OpenAI-compatible/LiteLLM surface the
 * provider client and probe use:
 *
 * - GET  /v1/models            — the served model list;
 * - POST /v1/chat/completions  — completions, optionally with usage.
 *
 * Failure/edge scenarios are deterministic and configurable:
 * - `requireApiKey`   — the wrong-key scenario (401 on mismatch);
 * - `badSchema`       — 200 with a schema-invalid body;
 * - `missingCapabilities` — tool-calling/JSON-mode requests get 400;
 * - `usageMode`       — usage reported / missing / invalid cost /
 *                       invalid currency;
 * - `latencyMs`       — slow responses (probe timeout scenarios);
 * - not listening     — the "unavailable" scenario (never start it, or
 *                       close it before probing).
 *
 * SAFETY: binds the loopback interface ONLY (127.0.0.1), port 0
 * (OS-assigned), records every request for assertions, and never
 * touches anything outside the process. It is test/demo infrastructure,
 * not a production provider.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Shape of the usage object the fake attaches to completions. */
export type LitellmFakeUsageMode =
  'reported' | 'reported-cost' | 'missing' | 'invalid-cost' | 'invalid-currency';

export interface LitellmFakeOptions {
  /**
   * When set, requests must carry `Authorization: Bearer <key>`; a
   * mismatch answers 401 (the wrong-key scenario). Unset: no auth gate.
   */
  requireApiKey?: string;
  /** Model aliases served (default: ['fake-local']). */
  models?: string[];
  /** Answer 200 with a schema-invalid models body (bad-schema scenario). */
  badSchema?: boolean;
  /**
   * Reject tool-calling and JSON-mode completion requests with 400
   * (missing-capabilities scenario).
   */
  missingCapabilities?: boolean;
  /** Usage shape on completions (default 'reported'). */
  usageMode?: LitellmFakeUsageMode;
  /** Delay every response by this many ms (timeout scenarios). */
  latencyMs?: number;
  /** Assistant content for completions (deterministic default). */
  responseText?: string;
  /**
   * Route a completion by a substring of its serialized request
   * body (first match wins), falling back to responseText. Lets a
   * test answer one role (e.g. the reviewer) differently from the
   * planner on a single fake instance.
   */
  responsesBySubstring?: { substring: string; responseText: string }[];
}

export interface LitellmFakeRequestRecord {
  method: string;
  url: string;
  authorization: string | undefined;
  body: unknown;
}

export interface LitellmFake {
  /** Base URL without a trailing slash (http://127.0.0.1:<port>). */
  url: string;
  /** Snapshot of the requests received so far. */
  requests(): LitellmFakeRequestRecord[];
  /** Stop the server and drop keep-alive connections (idempotent). */
  close(): Promise<void>;
}

/** Body size bound: the fake refuses oversized payloads (413). */
const MAX_BODY_BYTES = 1024 * 1024;

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function usageFor(mode: LitellmFakeUsageMode): Record<string, unknown> | undefined {
  switch (mode) {
    case 'missing':
      return undefined;
    case 'invalid-cost':
      return { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: -1 };
    case 'invalid-currency':
      return {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        cost: 0.5,
        currency: 'DOLLARS',
      };
    case 'reported':
      return { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    case 'reported-cost':
      // Valid usage WITH a reported price (F5-4 slice 7 round-2 P2: the
      // refused-result usage evidence must be observable end to end).
      return {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        cost: 0.02,
        currency: 'USD',
      };
  }
}

/** True when the text parses as a JSON object (not an array or scalar). */
function isJsonObjectText(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * Start the fake on an OS-assigned loopback port. Resolves once the
 * server is listening; `close()` is idempotent and also drops idle
 * keep-alive connections (undici holds them open otherwise).
 */
export async function startLitellmFake(options: LitellmFakeOptions = {}): Promise<LitellmFake> {
  const models = options.models ?? ['fake-local'];
  const usageMode = options.usageMode ?? 'reported';
  const responseText = options.responseText ?? 'fake-ok';
  const received: LitellmFakeRequestRecord[] = [];
  let closed = false;

  const server: Server = createServer((request, response) => {
    void (async (): Promise<void> => {
      const url = request.url ?? '';
      const authorization = request.headers.authorization;
      let body: unknown;
      try {
        const raw = await readBody(request);
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'invalid request body' } }));
        return;
      }
      received.push({ method: request.method ?? '', url, authorization, body });

      if (options.latencyMs !== undefined && options.latencyMs > 0) {
        await delay(options.latencyMs);
      }
      if (closed) {
        return; // Shutdown raced an in-flight request; drop it.
      }

      // Auth gate (the wrong-key scenario).
      if (options.requireApiKey !== undefined) {
        const expected = `Bearer ${options.requireApiKey}`;
        if (authorization !== expected) {
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              error: { message: 'Incorrect API key provided', type: 'invalid_request_error' },
            }),
          );
          return;
        }
      }

      const send = (status: number, payload: unknown): void => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      };

      if (request.method === 'GET' && url === '/v1/models') {
        if (options.badSchema === true) {
          // 200 with a body that fails the models-list schema.
          send(200, { data: 'not-an-array' });
          return;
        }
        send(200, {
          object: 'list',
          data: models.map((id) => ({ id, object: 'model', created: 0, owned_by: 'litellm-fake' })),
        });
        return;
      }

      if (request.method === 'POST' && url === '/v1/chat/completions') {
        const bodyRecord = (body ?? {}) as Record<string, unknown>;
        const wantsTools = Array.isArray(bodyRecord.tools) && bodyRecord.tools.length > 0;
        const responseFormat = bodyRecord.response_format as Record<string, unknown> | undefined;
        const wantsJsonMode = responseFormat?.type === 'json_object';
        if (options.missingCapabilities === true && (wantsTools || wantsJsonMode)) {
          send(400, {
            error: {
              message: 'this model does not support tool calling or JSON mode',
              type: 'invalid_request_error',
            },
          });
          return;
        }
        const usage = usageFor(usageMode);
        // JSON mode: a model that honors response_format answers with a
        // JSON object — never plain text. The probe verifies structured
        // output by parsing the content (F3 review P2), so the fake must
        // behave like a JSON-mode-capable model here: use the configured
        // responseText when it is already a JSON object, otherwise a
        // minimal JSON object.
        const routed = options.responsesBySubstring?.find((entry) =>
          JSON.stringify(body).includes(entry.substring),
        );
        const effectiveText = routed?.responseText ?? responseText;
        const content =
          wantsJsonMode && !isJsonObjectText(effectiveText) ? '{"probe":"ok"}' : effectiveText;
        send(200, {
          id: 'chatcmpl-fake',
          object: 'chat.completion',
          created: 0,
          model: typeof bodyRecord.model === 'string' ? bodyRecord.model : models[0],
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content,
                // A tool-calling-capable model answers a tools
                // request with a tool call, not plain text.
                ...(wantsTools
                  ? {
                      tool_calls: [
                        {
                          id: 'call-fake',
                          type: 'function',
                          function: { name: 'probe_tool', arguments: '{}' },
                        },
                      ],
                    }
                  : {}),
              },
              finish_reason: wantsTools ? 'tool_calls' : 'stop',
            },
          ],
          ...(usage === undefined ? {} : { usage }),
        });
        return;
      }

      send(404, { error: { message: `no route for ${request.method} ${url}` } });
    })().catch(() => {
      // A dropped request (client abort, oversized body) — the fake
      // stays up; nothing to answer.
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // Loopback ONLY — the fake must never bind an external interface.
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    requests: () => [...received],
    close: async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // undici keep-alive connections would otherwise hold the server
        // open past close(); drop them (Node 18.2+).
        server.closeAllConnections();
      });
    },
  };
}
