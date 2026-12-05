/**
 * Application logger (pino).
 *
 * `loggerOptions` is shared with the Fastify instance so application logs
 * and request logs carry the same level and redaction config (AGENTS.md:
 * logs are redacted; never commit or log credentials).
 */
import pino, { type LoggerOptions } from 'pino';
import { config } from './config.js';

/**
 * Paths that must never reach the logs. Covers cookie/auth headers and
 * common secret field names at any depth.
 */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.cookie',
  'req.headers.authorization',
  '*.password',
  '*.passwd',
  '*.secret',
  '*.sessionSecret',
  '*.token',
  '*.apiKey',
  '*.api_key',
  '*.accessToken',
  '*.refreshToken',
];

/** Shared pino options: standalone logger and Fastify request logs agree. */
export const loggerOptions: LoggerOptions = {
  level: config.logLevel,
  redact: {
    paths: [...REDACT_PATHS],
    censor: '[redacted]',
  },
  transport: {
    target: 'pino-pretty',
    options: {
      translateTime: 'HH:MM:ss Z',
      ignore: 'pid,hostname',
    },
  },
};

export const logger = pino(loggerOptions);
