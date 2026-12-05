import { z } from 'zod';

const configSchema = z.object({
  nodeEnv: z.enum(['development', 'production', 'test']).default('development'),
  port: z.coerce.number().default(3000),
  host: z.string().default('127.0.0.1'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  sessionSecret: z.string().min(32).default('dev-secret-change-in-production-min-32-chars'),
  dbPath: z.string().default('./data/dev.sqlite'),
});

export const config = configSchema.parse({
  nodeEnv: process.env.NODE_ENV,
  port: process.env.PORT,
  host: process.env.HOST,
  logLevel: process.env.LOG_LEVEL,
  sessionSecret: process.env.SESSION_SECRET,
  dbPath: process.env.DB_PATH,
});

export type Config = z.infer<typeof configSchema>;
