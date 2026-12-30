import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfToken } from '../auth/csrf.js';
import { SESSION_COOKIE_NAME, verifySession } from '../auth/sessions.js';
import { loadCredentialByAccountId } from '../auth/account-store.js';
import { authenticationRequiredError, csrfFailedError } from '../auth/errors.js';
import { invalidIdError } from '../board/errors.js';
import { invalidConversationError } from '../conversation/errors.js';
import { attachToMessage } from '../attachments/store.js';
import {
  appendEntry,
  discardDraft,
  getDraft,
  listHistory,
  saveDraft,
} from '../conversation/store.js';
import {
  claimNextQueuedMessage,
  deliverClaimedMessage,
  enqueueMessage,
  listQueuedMessages,
  reclaimUncertainMessage,
  markQueuedMessageUncertain,
  withdrawQueuedMessage,
  type QueuedMessage,
} from '../conversation/queue.js';

export interface ConversationRoutesOptions {
  db: AppDatabase;
  sessionDeps?: SessionDeps;
  now?: () => Date;
}
function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw invalidIdError(raw);
  }
  return id;
}
function parseQueryInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw invalidConversationError(`${name} must be a non-negative integer.`);
  }
  return Number(raw);
}
export async function conversationRoutes(
  server: FastifyInstance,
  options: ConversationRoutesOptions,
): Promise<void> {
  const { db } = options;
  const sessionDeps: SessionDeps = options.sessionDeps ?? {};
  const guard = requireSession(db, sessionDeps);
  function actor(request: { cookies: Record<string, string | undefined> }): string {
    const token = request.cookies[SESSION_COOKIE_NAME];
    if (token === undefined) {
      throw authenticationRequiredError();
    }
    const v = verifySession(db, token, sessionDeps);
    if (!v.valid) {
      throw authenticationRequiredError();
    }
    const cred = loadCredentialByAccountId(db, v.session.accountId);
    if (cred === undefined) {
      throw authenticationRequiredError();
    }
    return cred.username;
  }
  function assertCsrf(request: {
    headers: Record<string, unknown>;
    cookies: Record<string, string | undefined>;
  }): void {
    const h = request.headers[CSRF_HEADER_NAME];
    if (
      !verifyCsrfToken(typeof h === 'string' ? h : undefined, request.cookies[CSRF_COOKIE_NAME])
    ) {
      throw csrfFailedError();
    }
  }
  interface CardParams {
    Params: { cardId: string; purpose: string };
    Querystring: { projectId?: string; limit?: string; beforeSeq?: string };
  }
  server.get<CardParams>(
    '/api/v1/cards/:cardId/history',
    { preHandler: guard },
    async (request) => {
      const cardId = parseId(request.params.cardId);
      const projectId = parseQueryInt(request.query.projectId, 'projectId');
      if (projectId === undefined) {
        throw invalidConversationError('projectId query parameter is required.');
      }
      return listHistory(db, {
        projectId,
        cardId,
        limit: parseQueryInt(request.query.limit, 'limit'),
        beforeSeq: parseQueryInt(request.query.beforeSeq, 'beforeSeq'),
      });
    },
  );
  server.post<CardParams & { Body: { projectId: number; kind: string; body: string } }>(
    '/api/v1/cards/:cardId/history',
    { preHandler: guard },
    async (request, reply) => {
      assertCsrf(request);
      const key = request.headers['idempotency-key'];
      if (typeof key !== 'string' || key === '') {
        throw invalidConversationError('idempotency-key header is required.');
      }
      const outcome = appendEntry(
        db,
        {
          projectId: request.body.projectId,
          cardId: parseId(request.params.cardId),
          kind: request.body.kind,
          body: request.body.body,
          clientIntent: key,
        },
        { actor: actor(request), now: options.now },
      );
      return reply.code(outcome.duplicate ? 200 : 201).send({ ...outcome });
    },
  );
  server.get<CardParams>(
    '/api/v1/cards/:cardId/drafts/:purpose',
    { preHandler: guard },
    async (request) => {
      const projectId = parseQueryInt(request.query.projectId, 'projectId');
      if (projectId === undefined) {
        throw invalidConversationError('projectId query parameter is required.');
      }
      return {
        draft: getDraft(db, {
          user: actor(request),
          projectId,
          cardId: parseId(request.params.cardId),
          purpose: request.params.purpose,
        }),
      };
    },
  );
  server.put<CardParams & { Body: { projectId: number; body: string; expectedRevision: number } }>(
    '/api/v1/cards/:cardId/drafts/:purpose',
    { preHandler: guard },
    async (request) => {
      assertCsrf(request);
      return {
        draft: saveDraft(
          db,
          {
            user: actor(request),
            projectId: request.body.projectId,
            cardId: parseId(request.params.cardId),
            purpose: request.params.purpose,
            body: request.body.body,
            expectedRevision: request.body.expectedRevision,
          },
          { actor: actor(request), now: options.now },
        ),
      };
    },
  );
  server.delete<CardParams>(
    '/api/v1/cards/:cardId/drafts/:purpose',
    { preHandler: guard },
    async (request) => {
      assertCsrf(request);
      const projectId = parseQueryInt(request.query.projectId, 'projectId');
      if (projectId === undefined) {
        throw invalidConversationError('projectId query parameter is required.');
      }
      return {
        discarded: discardDraft(db, {
          user: actor(request),
          projectId,
          cardId: parseId(request.params.cardId),
          purpose: request.params.purpose,
        }),
      };
    },
  );

  interface MsgParams {
    Params: { cardId: string; messageId: string };
    Querystring: { projectId?: string };
  }
  server.get<MsgParams>(
    '/api/v1/cards/:cardId/messages',
    { preHandler: guard },
    async (request) => {
      const projectId = parseQueryInt(request.query.projectId, 'projectId');
      if (projectId === undefined) {
        throw invalidConversationError('projectId query parameter is required.');
      }
      return {
        messages: listQueuedMessages(db, {
          user: actor(request),
          projectId,
          cardId: parseId(request.params.cardId),
        }),
      };
    },
  );
  server.post<
    MsgParams & {
      Body: {
        projectId: number;
        body: string;
        deliveryKind?: string;
        purpose?: string;
        expectedDraftRevision?: number;
        attachmentIds?: number[];
      };
    }
  >('/api/v1/cards/:cardId/messages', { preHandler: guard }, async (request, reply) => {
    assertCsrf(request);
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || key === '') {
      throw invalidConversationError('idempotency-key header is required.');
    }
    const user = actor(request);
    const before = listQueuedMessagesSafe(
      db,
      user,
      request.body.projectId,
      parseId(request.params.cardId),
    );
    const message: QueuedMessage = enqueueMessage(
      db,
      {
        user,
        projectId: request.body.projectId,
        cardId: parseId(request.params.cardId),
        body: request.body.body,
        clientIntent: key,
        deliveryKind: request.body.deliveryKind,
        purpose: request.body.purpose,
        expectedDraftRevision: request.body.expectedDraftRevision,
        attachmentIds: request.body.attachmentIds,
      },
      { actor: user, now: options.now },
    );
    const attachments =
      request.body.attachmentIds !== undefined && request.body.attachmentIds.length > 0
        ? attachToMessage(db, {
            user,
            projectId: request.body.projectId,
            cardId: parseId(request.params.cardId),
            messageId: message.id,
            attachmentIds: request.body.attachmentIds,
          })
        : [];
    return reply.code(before.some((m) => m.id === message.id) ? 200 : 201).send({
      message,
      attachments,
      requiresConfirmation: request.body.body.trim().length === 0 && attachments.length > 0,
    });
  });
  function listQueuedMessagesSafe(
    db: AppDatabase,
    user: string,
    projectId: number,
    cardId: number,
  ): QueuedMessage[] {
    try {
      return listQueuedMessages(db, { user, projectId, cardId });
    } catch {
      return [];
    }
  }
  server.post<MsgParams & { Querystring: { projectId?: string } }>(
    '/api/v1/cards/:cardId/messages/claim-next',
    { preHandler: guard },
    async (request) => {
      assertCsrf(request);
      const user = actor(request);
      const projectId = parseQueryInt(request.query.projectId, 'projectId');
      if (projectId === undefined) {
        throw invalidConversationError('projectId query parameter is required.');
      }
      return {
        message: claimNextQueuedMessage(
          db,
          { user, projectId, cardId: parseId(request.params.cardId) },
          { actor: user, now: options.now },
        ),
      };
    },
  );
  const byId = (
    request: {
      params: { cardId: string; messageId: string };
      query: { projectId?: string };
      headers: Record<string, unknown>;
      cookies: Record<string, string | undefined>;
    },
    fn: (user: string, projectId: number, cardId: number, messageId: number) => unknown,
  ): unknown => {
    assertCsrf(request);
    const user = actor(request);
    const projectId = parseQueryInt(request.query.projectId, 'projectId');
    if (projectId === undefined) {
      throw invalidConversationError('projectId query parameter is required.');
    }
    return fn(user, projectId, parseId(request.params.cardId), parseId(request.params.messageId));
  };
  server.post<MsgParams>(
    '/api/v1/cards/:cardId/messages/:messageId/withdraw',
    { preHandler: guard },
    async (request) =>
      byId(request, (u, p, c, m) => ({
        message: withdrawQueuedMessage(db, { user: u, projectId: p, cardId: c, messageId: m }),
      })),
  );
  server.post<MsgParams>(
    '/api/v1/cards/:cardId/messages/:messageId/deliver',
    { preHandler: guard },
    async (request) =>
      byId(request, (u, p, c, m) => ({
        message: deliverClaimedMessage(
          db,
          { user: u, projectId: p, cardId: c, messageId: m },
          { actor: u, now: options.now },
        ),
      })),
  );
  server.post<MsgParams>(
    '/api/v1/cards/:cardId/messages/:messageId/uncertain',
    { preHandler: guard },
    async (request) =>
      byId(request, (u, p, c, m) => ({
        message: markQueuedMessageUncertain(db, { user: u, projectId: p, cardId: c, messageId: m }),
      })),
  );
  server.post<MsgParams>(
    '/api/v1/cards/:cardId/messages/:messageId/reclaim',
    { preHandler: guard },
    async (request) =>
      byId(request, (u, p, c, m) => ({
        message: reclaimUncertainMessage(
          db,
          { user: u, projectId: p, cardId: c, messageId: m },
          { actor: u, now: options.now },
        ),
      })),
  );
}
