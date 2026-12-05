/**
 * Shared helper: bundles a TypeScript child fixture into a self-contained
 * ESM file so integration tests can spawn it with plain `node`.
 *
 * Why not `node --import tsx` for children: the tsx/esbuild-service cold
 * start proved flaky under coverage load on shared CI runners (marker
 * waits timing out), and a bundle removes that variance entirely — child
 * start drops to ~100ms with no service inside the race window.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import type { Plugin } from 'esbuild';

/**
 * esbuild does not map TypeScript's NodeNext `.js` import specifiers back
 * to their `.ts` sources. This tiny resolver does, so the real production
 * modules can be bundled into child fixtures.
 */
export const jsToTsPlugin: Plugin = {
  name: 'js-to-ts',
  setup(buildCtx): void {
    buildCtx.onResolve({ filter: /\.js$/ }, (args): { path: string } | null => {
      if (!args.path.startsWith('.')) {
        return null;
      }
      const tsPath = resolve(args.resolveDir, `${args.path.slice(0, -3)}.ts`);
      return existsSync(tsPath) ? { path: tsPath } : null;
    });
  },
};

export interface BuildChildBundleOptions {
  /** Absolute path to the TypeScript entry (the child fixture). */
  entry: string;
  /** Absolute output path (`.mjs`) for the self-contained bundle. */
  outfile: string;
}

/** Bundle one child fixture; rejects with esbuild's error on failure. */
export async function buildChildBundle(options: BuildChildBundleOptions): Promise<void> {
  await build({
    entryPoints: [options.entry],
    outfile: options.outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    plugins: [jsToTsPlugin],
    logLevel: 'silent',
  });
}
