#!/usr/bin/env node
/**
 * DEV-ONLY loopback forwarder for provider E2E evidence.
 *
 * NOT a production feature: this script exists only so the gated
 * provider-lifecycle spec can reach a provider through a loopback
 * endpoint, which is the only transport the production endpoint
 * validator accepts over http. The production validator is unchanged
 * (HTTPS required elsewhere). The UPSTREAM hop is always HTTPS with
 * certificate verification — plaintext forwarding is refused, since
 * this carries the bearer credential and request contents.
 *
 * Behaviour: listens on 127.0.0.1 (port from --port or
 * ACC_E2E_FORWARDER_PORT, default 14000) and proxies /v1/* requests
 * to the upstream (env ACC_E2E_FORWARDER_UPSTREAM, default
 * https://192.168.100.49:4000). Headers and bodies are forwarded
 * unchanged, except hop-by-hop headers. Authorization is NEVER
 * logged. Node stdlib only — no dependencies.
 *
 * Usage:
 *   ACC_E2E_FORWARDER_UPSTREAM=https://provider.example:4000 node scripts/provider-forwarder.mjs [--port 14000]
 *
 * Prints `FORWARDER_READY <port>` on stdout once listening, so test
 * global setup can wait for readiness without polling.
 */
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const args = process.argv.slice(2);
const portArg = args[args.indexOf('--port') + 1];
const port = Number(
  portArg ?? process.env.ACC_E2E_FORWARDER_PORT ?? '14000',
);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`provider-forwarder: invalid port ${String(port)}`);
  process.exit(2);
}
const upstream = new URL(
  process.env.ACC_E2E_FORWARDER_UPSTREAM ?? 'https://192.168.100.49:4000',
);
// HTTPS only, with certificate verification: the forwarder carries the
// bearer credential and request contents, so a plaintext LAN hop
// would recreate the exposure the production transport policy rejects
// (technical-specification.md §18). The local loopback hop stays
// plain HTTP by design — it is the validator-permitted loopback case.
if (upstream.protocol !== 'https:') {
  console.error('provider-forwarder: upstream must be https (certificate verification on)');
  process.exit(2);
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function pickHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(name.toLowerCase()) || value === undefined) continue;
    out[name] = value;
  }
  return out;
}

const server = createServer((req, res) => {
  if (!req.url?.startsWith('/v1/')) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('forwarder: only /v1/* is proxied\n');
    return;
  }
  const target = new URL(req.url, upstream);
  const upstreamRes = (upstream.protocol === 'https:' ? httpsRequest : httpRequest)(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || undefined,
      path: target.pathname + target.search,
      method: req.method,
      headers: pickHeaders(req.headers),
      // Explicit, not inherited: an untrusted/expired/mismatched
      // upstream certificate must fail the proxy, never be trusted.
      ...(upstream.protocol === 'https:' ? { rejectUnauthorized: true } : {}),
    },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, pickHeaders(upRes.headers));
      upRes.pipe(res);
    },
  );
  upstreamRes.on('error', (err) => {
    console.error(`provider-forwarder: upstream error ${err.code ?? 'unknown'} (${req.method} ${req.url})`);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('forwarder: upstream unreachable\n');
  });
  req.pipe(upstreamRes);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`FORWARDER_READY ${port}`);
});
