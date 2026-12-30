import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/database.js';
import { requireSession } from './auth.js';
import type { SessionDeps } from '../auth/sessions.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfToken } from '../auth/csrf.js';
import { SESSION_COOKIE_NAME, verifySession } from '../auth/sessions.js';
import { loadCredentialByAccountId } from '../auth/account-store.js';
import { authenticationRequiredError, csrfFailedError } from '../auth/errors.js';
import { invalidPreferenceError } from '../preferences/errors.js';
import {
  createSavedReply,
  deleteSavedReply,
  getProfilePreferences,
  getProjectAppearance,
  listSavedReplies,
  restoreProfileDefaults,
  restoreProjectAppearance,
  updateProfilePreferences,
  updateProjectAppearance,
  updateSavedReply,
} from '../preferences/store.js';
import { insertAtCursor } from '../preferences/validate.js';
import { VERSION } from '../version.js';

export interface PreferenceRoutesOptions {
  db: AppDatabase;
  sessionDeps?: SessionDeps;
  now?: () => Date;
}
const parseId = (raw: string): number => {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw invalidPreferenceError('Invalid id.');
  }
  return id;
};
export async function preferenceRoutes(
  server: FastifyInstance,
  options: PreferenceRoutesOptions,
): Promise<void> {
  const { db } = options;
  const guard = requireSession(db, options.sessionDeps ?? {});
  const actor = (request: { cookies: Record<string, string | undefined> }): string => {
    const v = verifySession(
      db,
      request.cookies[SESSION_COOKIE_NAME] as string,
      options.sessionDeps ?? {},
    );
    const cred = v.valid ? loadCredentialByAccountId(db, v.session.accountId) : undefined;
    if (!cred) {
      throw authenticationRequiredError();
    }
    return cred.username;
  };
  const csrf = (request: {
    headers: Record<string, unknown>;
    cookies: Record<string, string | undefined>;
  }): void => {
    if (
      !verifyCsrfToken(
        typeof request.headers[CSRF_HEADER_NAME] === 'string'
          ? (request.headers[CSRF_HEADER_NAME] as string)
          : undefined,
        request.cookies[CSRF_COOKIE_NAME],
      )
    ) {
      throw csrfFailedError();
    }
  };
  interface IdP {
    Params: { replyId: string };
  }
  interface ProjP {
    Params: { projectId: string };
  }
  interface Body {
    Body: Record<string, unknown>;
  }
  server.get('/api/v1/preferences/saved-replies', { preHandler: guard }, async (request) => ({
    savedReplies: listSavedReplies(db, actor(request)),
  }));
  server.post<Body>(
    '/api/v1/preferences/saved-replies',
    { preHandler: guard },
    async (request, reply) => {
      csrf(request);
      return reply.code(201).send({
        savedReply: createSavedReply(
          db,
          actor(request),
          request.body as { name: unknown; text: unknown; buttonLabel?: unknown },
          { now: options.now },
        ),
      });
    },
  );
  server.put<IdP & Body>(
    '/api/v1/preferences/saved-replies/:replyId',
    { preHandler: guard },
    async (request) => {
      csrf(request);
      return {
        savedReply: updateSavedReply(
          db,
          actor(request),
          parseId(request.params.replyId),
          request.body as { name: unknown; text: unknown; buttonLabel?: unknown },
          { now: options.now },
        ),
      };
    },
  );
  server.delete<IdP>(
    '/api/v1/preferences/saved-replies/:replyId',
    { preHandler: guard },
    async (request, reply) => {
      csrf(request);
      deleteSavedReply(db, actor(request), parseId(request.params.replyId));
      return reply.code(204).send();
    },
  );
  // Insert preview only: returns the would-be draft text. Never sends.
  server.post<IdP & Body>(
    '/api/v1/preferences/saved-replies/:replyId/preview',
    { preHandler: guard },
    async (request) => {
      csrf(request);
      const replyId = parseId(request.params.replyId);
      const found = listSavedReplies(db, actor(request)).find((r) => r.id === replyId);
      if (!found) {
        throw invalidPreferenceError('Saved reply not found.');
      }
      const draft = typeof request.body?.draft === 'string' ? request.body.draft : '';
      const cursor = typeof request.body?.cursor === 'number' ? request.body.cursor : draft.length;
      const result = insertAtCursor(draft, cursor, found.text);
      return {
        preview: {
          ...result,
          replyId: found.id,
          destination: request.body?.destination ?? null,
          authorizes: false,
        },
      };
    },
  );
  server.get('/api/v1/preferences/profile', { preHandler: guard }, async (request) => ({
    profile: getProfilePreferences(db, actor(request)),
    release: { version: VERSION },
  }));
  server.put<Body>('/api/v1/preferences/profile', { preHandler: guard }, async (request) => {
    csrf(request);
    return {
      profile: updateProfilePreferences(db, actor(request), request.body, { now: options.now }),
    };
  });
  server.post(
    '/api/v1/preferences/profile/restore-default',
    { preHandler: guard },
    async (request) => {
      csrf(request);
      return { profile: restoreProfileDefaults(db, actor(request), { now: options.now }) };
    },
  );
  server.get<ProjP>(
    '/api/v1/preferences/projects/:projectId/appearance',
    { preHandler: guard },
    async (request) => ({
      appearance: getProjectAppearance(db, parseId(request.params.projectId)),
    }),
  );
  server.put<ProjP & Body>(
    '/api/v1/preferences/projects/:projectId/appearance',
    { preHandler: guard },
    async (request) => {
      csrf(request);
      return {
        appearance: updateProjectAppearance(
          db,
          parseId(request.params.projectId),
          request.body?.theme,
          { now: options.now },
        ),
      };
    },
  );
  server.post<ProjP>(
    '/api/v1/preferences/projects/:projectId/appearance/restore-default',
    { preHandler: guard },
    async (request) => {
      csrf(request);
      return {
        appearance: restoreProjectAppearance(db, parseId(request.params.projectId), {
          now: options.now,
        }),
      };
    },
  );
}
