export class PreferenceError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'PreferenceError';
    this.statusCode = statusCode;
  }
}
export const invalidPreferenceError = (r: string): PreferenceError => new PreferenceError(400, r);
export const preferenceNotFoundError = (): PreferenceError =>
  new PreferenceError(404, 'Saved reply not found.');
export const duplicateReplyError = (name: string): PreferenceError =>
  new PreferenceError(
    409,
    `A saved reply named "${name}" already exists for this account. Choose a different label.`,
  );
export const contrastError = (ratio: number): PreferenceError =>
  new PreferenceError(
    400,
    `Color choice fails contrast validation (${ratio.toFixed(2)}:1, need >= 4.5:1).`,
  );
