/**
 * Trusted executable resolution (M1-1a): executables are resolved
 * only from trusted host configuration — an explicit absolute path
 * per provider. No PATH search, no operator/user-supplied paths.
 */

import { isAbsolute } from 'node:path';
import type { CliProviderId } from './capability.js';

export type TrustedHostConfig = Partial<Record<CliProviderId, string>>;

export class UntrustedExecutableError extends Error {
  constructor(provider: CliProviderId) {
    super(`No trusted host-configured executable for provider ${provider}`);
    this.name = 'UntrustedExecutableError';
  }
}

export function resolveExecutable(provider: CliProviderId, hostConfig: TrustedHostConfig): string {
  const candidate = hostConfig[provider];
  if (!candidate || !isAbsolute(candidate)) {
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
