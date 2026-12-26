#!/usr/bin/env node
// Live worker child process (real Windows process). Calls LiteLLM and
// writes exactly one JSON candidate/verdict file. No other writes.
// Env: LIVE_DEMO_ENDPOINT, LIVE_DEMO_MODEL, LIVE_DEMO_KEY (or any
// *_API_KEY env), LIVE_DEMO_ROLE=worker|reviewer, LIVE_DEMO_WORKER_ID,
// LIVE_DEMO_OUTPUT, LIVE_DEMO_PROMPT_FILE, LIVE_DEMO_INTERRUPT=1
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const env = process.env;
// LIVE_DEMO_INTERRUPT is honoured AFTER the LiteLLM dispatch below:
// the request is made but the process dies before writing any
// durable candidate, modelling an ambiguous post-dispatch outcome.
const key =
  env.LIVE_DEMO_KEY || Object.entries(env).find(([k, v]) => /_API_KEY$/.test(k) && v)?.[1];
if (!key) {
  console.error('no LiteLLM API key in environment');
  process.exit(2);
}
const endpoint = (env.LIVE_DEMO_ENDPOINT || 'http://192.168.100.49:4000').replace(/\/$/, '');
const model = env.LIVE_DEMO_MODEL || 'glimmer:single-low';
const prompt = readFileSync(env.LIVE_DEMO_PROMPT_FILE, 'utf8');
const res = await fetch(`${endpoint}/v1/chat/completions`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model, max_tokens: 512, messages: [{ role: 'user', content: prompt }] }),
});
if (!res.ok) {
  console.error(`LiteLLM HTTP ${res.status}`);
  process.exit(3);
}
if (env.LIVE_DEMO_INTERRUPT === '1' && !existsSync(env.LIVE_DEMO_OUTPUT)) {
  process.stderr.write('worker interrupted after dispatch, before writing candidate\n');
  process.exit(42);
}
const body = await res.json();
const content = body?.choices?.[0]?.message?.content ?? '';
// Extract first JSON object from the model reply (models may add prose).
const start = content.indexOf('{');
const end = content.lastIndexOf('}');
if (start < 0 || end <= start) {
  console.error('no JSON object in model reply');
  process.exit(4);
}
let parsed;
try {
  parsed = JSON.parse(content.slice(start, end + 1));
} catch {
  console.error('unparseable JSON');
  process.exit(4);
}
writeFileSync(
  env.LIVE_DEMO_OUTPUT,
  JSON.stringify({ ...parsed, _usage: body.usage ?? null, _model: body.model ?? model }),
);
console.log(
  `worker ${env.LIVE_DEMO_WORKER_ID ?? env.LIVE_DEMO_ROLE} wrote ${env.LIVE_DEMO_OUTPUT}`,
);
