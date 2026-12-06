/**
 * Unmocked capability report publisher (F0 review item 8).
 *
 * Runs the REAL capability probes against this machine — no mocks, no
 * fakes — and prints the report as JSON. CI runs this on every OS and
 * publishes the result as an artifact + job summary; humans run it
 * locally before claiming capability support for a workspace volume.
 *
 * Usage:
 *   npm run capabilities:report                      # print JSON to stdout
 *   npm run capabilities:report -- --out=report.json # also write to a file
 *   npm run capabilities:report -- --dir=<path>     # scope fs probes to <path>
 *
 * The probes are fail-closed by construction (see
 * src/server/capabilities/index.ts): `unsupported`/`unproven` means the
 * dependent feature stays disabled. Consumers MUST gate on `isSupported()`
 * AND the structured `facts` of the capability they need.
 */
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runCapabilityProbes } from '../src/server/capabilities/index.js';

const args = process.argv.slice(2);
const outArg = args.find((a) => a.startsWith('--out='));
const dirArg = args.find((a) => a.startsWith('--dir='));

const options =
  dirArg !== undefined && dirArg.slice('--dir='.length) !== ''
    ? { probeDir: resolve(dirArg.slice('--dir='.length)) }
    : {};

const report = await runCapabilityProbes(options);

const json = `${JSON.stringify(report, null, 2)}\n`;
process.stdout.write(json);

if (outArg !== undefined) {
  const outPath = outArg.slice('--out='.length);
  if (outPath === '') {
    process.stderr.write('--out= requires a file path\n');
    process.exit(2);
  }
  writeFileSync(outPath, json, 'utf8');
}
