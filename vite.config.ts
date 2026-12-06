/**
 * Vite config (client dev server + build).
 *
 * The dev proxy target follows the DOCUMENTED backend host and port
 * (`HOST`/`PORT` from the environment / `.env`, defaults matching
 * `src/server/config.ts`) — F0 review item 10: a custom backend port in
 * `.env` must not be ignored by the proxy.
 */
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

/** First value that is neither null/undefined nor empty/whitespace-only. */
function firstNonEmpty(...values: ReadonlyArray<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed !== undefined && trimmed !== '') {
      return trimmed;
    }
  }
  return undefined;
}

/**
 * Dev proxy target from the documented backend host/port env vars.
 * Empty/whitespace values fall back to the documented defaults
 * (127.0.0.1:3000), matching `src/server/config.ts`. Exported for tests.
 */
export function devProxyTarget(env: NodeJS.ProcessEnv): string {
  const host = firstNonEmpty(env.HOST) ?? '127.0.0.1';
  const port = firstNonEmpty(env.PORT) ?? '3000';
  return `http://${host}:${port}`;
}

export default defineConfig(({ mode }) => {
  // loadEnv with the '' prefix reads every variable from .env/.env.local
  // (real process.env values keep precedence), so the proxy follows the
  // same HOST/PORT the backend would bind.
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [react()],
    root: 'src/client',
    build: {
      outDir: '../../dist/client',
      emptyOutDir: true,
      sourcemap: true,
    },
    resolve: {
      alias: {
        '@': path.resolve(rootDir, 'src/client'),
        '@shared': path.resolve(rootDir, 'src/shared'),
      },
    },
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: devProxyTarget(env),
          changeOrigin: true,
        },
      },
    },
  };
});
