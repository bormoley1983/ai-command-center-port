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
import {
  getAttachment,
  listAttachments,
  removeAttachment,
  uploadAttachment,
} from '../attachments/store.js';
import { ATTACHMENT_LIMITS } from '../attachments/validate.js';

export interface AttachmentRoutesOptions {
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
function parseQueryInt(raw: string | undefined, name: string): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw invalidConversationError(
      `${name} query parameter is required and must be a non-negative integer.`,
    );
  }
  return Number(raw);
}
export async function attachmentRoutes(
  server: FastifyInstance,
  options: AttachmentRoutesOptions,
): Promise<void> {
  const { db } = options;
  const sessionDeps: SessionDeps = options.sessionDeps ?? {};
  const guard = requireSession(db, sessionDeps);
  server.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: ATTACHMENT_LIMITS.maxBytesPerFile + 1024 * 1024 },
    (_req, body, done) => done(null, body as Buffer),
  );
  function actor(request: { cookies: Record<string, string | undefined> }): string {
    // The requireSession preHandler has already verified the session
    // token; only the credential lookup can still fail here.
    const token = request.cookies[SESSION_COOKIE_NAME];
    const v = verifySession(db, token as string, sessionDeps);
    // Guard-verified above, so v.valid is true here by construction.
    const cred = v.valid ? loadCredentialByAccountId(db, v.session.accountId) : undefined;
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
  interface P {
    Params: { cardId: string; attachmentId?: string };
    Querystring: { projectId?: string; name?: string; mediaType?: string };
  }
  server.post<P & { Body: Buffer }>(
    '/api/v1/cards/:cardId/attachments',
    { preHandler: guard },
    async (request, reply) => {
      assertCsrf(request);
      const name = request.query.name;
      if (name === undefined || name === '') {
        throw invalidConversationError('name query parameter is required.');
      }
      const bytes = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(String(request.body), 'utf8');
      const rec = uploadAttachment(
        db,
        {
          user: actor(request),
          projectId: parseQueryInt(request.query.projectId, 'projectId'),
          cardId: parseId(request.params.cardId),
          displayName: name,
          declaredMediaType: request.query.mediaType,
          bytes: new Uint8Array(bytes),
        },
        { now: options.now },
      );
      return reply.code(201).send({ attachment: rec });
    },
  );
  server.get<P>('/api/v1/cards/:cardId/attachments', { preHandler: guard }, async (request) => ({
    attachments: listAttachments(db, {
      user: actor(request),
      projectId: parseQueryInt(request.query.projectId, 'projectId'),
      cardId: parseId(request.params.cardId),
    }),
  }));
  server.get<P>(
    '/api/v1/cards/:cardId/attachments/:attachmentId',
    { preHandler: guard },
    async (request, reply) => {
      const { record, bytes } = getAttachment(db, {
        user: actor(request),
        projectId: parseQueryInt(request.query.projectId, 'projectId'),
        cardId: parseId(request.params.cardId),
        attachmentId: parseId(request.params.attachmentId!),
      });
      // Authenticated viewing only: restrictive, sandboxed, no sniffing.
      reply
        .header(
          'content-type',
          record.inlinePreview ? record.mediaType : 'application/octet-stream',
        )
        .header('content-disposition', record.inlinePreview ? 'inline' : 'attachment')
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cache-control', 'private, no-store');
      return reply.send(bytes);
    },
  );
  server.delete<P>(
    '/api/v1/cards/:cardId/attachments/:attachmentId',
    { preHandler: guard },
    async (request) => {
      assertCsrf(request);
      return {
        attachment: removeAttachment(db, {
          user: actor(request),
          projectId: parseQueryInt(request.query.projectId, 'projectId'),
          cardId: parseId(request.params.cardId),
          attachmentId: parseId(request.params.attachmentId!),
        }),
      };
    },
  );
}
