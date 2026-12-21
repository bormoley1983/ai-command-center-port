/**
 * Trusted executable resolution (M1-1a): executables are resolved
 * only from trusted host configuration — an explicit fully-qualified
 * absolute path per provider. No PATH search, no operator/user-supplied
 * paths. On Windows a drive-letter-qualified path is required:
 * `isAbsolute` alone accepts drive-root-relative paths (`\tools\…`)
 * whose meaning depends on the current drive.
 */

import type { CliProviderId } from './capability.js';

export type TrustedHostConfig = Partial<Record<CliProviderId, string>>;

export class UntrustedExecutableError extends Error {
  constructor(provider: CliProviderId) {
    super(`No trusted host-configured executable for provider ${provider}`);
    this.name = 'UntrustedExecutableError';
  }
}

function isFullyQualified(path: string): boolean {
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(path);
  }
  return path.startsWith('/');
}

export function resolveExecutable(provider: CliProviderId, hostConfig: TrustedHostConfig): string {
  const candidate = hostConfig[provider];
  if (!candidate || !isFullyQualified(candidate)) {
    throw new UntrustedExecutableError(provider);
  }
  return candidate;
}

/** Host config comes from the environment allowlist only. */
export function trustedHostConfigFromEnv(
  env: NodeJS.ProcessEnv,
  keys: Record<CliProviderId, string>,
): TrustedHostConfig {
  const config: TrustedHostConfig = {};
  for (const provider of Object.keys(keys) as CliProviderId[]) {
    const value = env[keys[provider]!];
    if (value) {
      config[provider] = value;
    }
  }
  return config;
}
