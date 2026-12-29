export class ConversationError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'ConversationError';
    this.statusCode = statusCode;
  }
}
export function conversationNotFoundError(): ConversationError {
  return new ConversationError(404, 'Conversation not found.');
}
export function invalidConversationError(reason: string): ConversationError {
  return new ConversationError(400, reason);
}
export function draftConflictError(expected: number, actual: number): ConversationError {
  return new ConversationError(
    409,
    `Draft was changed elsewhere (expected revision ${String(expected)}, found ${String(actual)}).`,
  );
}
