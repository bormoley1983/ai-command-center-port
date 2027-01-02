#!/usr/bin/env node
/**
 * H0-H4 live-operator evidence probe (report-only, never fabricates).
 * Reports installed tools / env presence only; live clone, installed-auth
 * and physical-offline checks stay pending until an operator runs them
 * with real credentials/remotes. Writes JSON receipt to stdout or --out.
 * Usage: node scripts/h0h4-evidence-probe.mjs [--out receipt.json]
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const probe = (cmd, args = ['--version']) => {
  try {
    return {
      installed: true,
      version: execFileSync(cmd, args, { encoding: 'utf8', timeout: 10000 }).trim().split('\n')[0],
    };
  } catch {
    return { installed: false, version: null };
  }
};
const outIdx = process.argv.indexOf('--out');
const receipt = {
  probe: 'h0h4-evidence',
  date: new Date().toISOString().slice(0, 10),
  platform: process.platform,
  node: process.version,
  tools: { git: probe('git'), codex: probe('codex'), claude: probe('claude') },
  envPresent: {
    SSH_AUTH_SOCK: Boolean(process.env.SSH_AUTH_SOCK),
    GIT_SSH_COMMAND: Boolean(process.env.GIT_SSH_COMMAND),
    HTTPS_PROXY: Boolean(process.env.HTTPS_PROXY ?? process.env.https_proxy),
    LITELLM_API_KEY: Boolean(process.env.LITELLM_API_KEY),
  },
  pending: [
    'Live SSH clone (authorized remote)',
    'Live HTTPS clone (authorized remote)',
    'Installed-auth Codex/Claude read-only smoke',
    'Physical offline rehearsal (network interrupt, both CLIs off)',
    'Live two-worker / team conflict correction on Windows candidate',
  ],
  fabricatedResults: false,
};
const text = JSON.stringify(receipt, null, 2);
if (outIdx >= 0) {
  mkdirSync(dirname(process.argv[outIdx + 1]), { recursive: true });
  writeFileSync(process.argv[outIdx + 1], text + '\n', 'utf8');
}
console.log(text);
