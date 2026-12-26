/** Typed launch errors (P02). Same status vocabulary as board/run errors. */
export class LaunchError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'LaunchError';
    this.statusCode = statusCode;
  }
}

export function invalidLaunchError(reason: string): LaunchError {
  return new LaunchError(400, reason);
}
export function launchProjectNotFoundError(id: number): LaunchError {
  return new LaunchError(404, `Project not found: ${String(id)}`);
}
export function launchCardNotFoundError(id: number): LaunchError {
  return new LaunchError(404, `Card not found: ${String(id)}`);
}
export function staleSettingsRevisionError(expected: number, actual: number): LaunchError {
  return new LaunchError(
    409,
    `Provider settings changed since the launch preview was shown (expected revision ${String(expected)}, found ${String(actual)}). Reload the preview and confirm again.`,
  );
}

export function staleModeRevisionError(expected: number, actual: number): LaunchError {
  return new LaunchError(
    409,
    `Launch mode was changed since it was read (expected revision ${String(expected)}, found ${String(actual)}). Reload and retry.`,
  );
}
export function staleCardRevisionError(expected: number, actual: number): LaunchError {
  return new LaunchError(
    409,
    `Card was modified since it was read (expected revision ${String(expected)}, found ${String(actual)}). Reload and retry.`,
  );
}
export function foregroundRunConflictError(
  cardId: number,
  runId: number,
  state: string,
): LaunchError {
  return new LaunchError(
    409,
    `Card ${String(cardId)} already has a foreground run ${String(runId)} in state ${state}. Inspect it instead of launching a second run.`,
  );
}
