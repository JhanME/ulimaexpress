import { z } from 'zod';
import { parseEnv } from '@ulexpress/shared';

const userEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3002),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  JWT_SECRET: z.string().min(16),
  JWT_EXPIRES_IN_SECONDS: z.coerce.number().int().positive().default(3600),
  DB_HOST: z.string().min(1).default('localhost'),
  DB_PORT: z.coerce.number().int().positive().default(5432),
  DB_NAME: z.string().min(1).default('ulexpress'),
  DB_USER: z.string().min(1).default('user_svc'),
  DB_PASSWORD: z.string().min(1).default('user_svc_dev_pass'),
  DB_SCHEMA: z.string().min(1).default('esquema_usuarios'),
  RABBITMQ_URL: z.string().min(1).default('amqp://ulexpress:ulexpress_dev_pass@localhost:5672'),
  RABBITMQ_EXCHANGE: z.string().min(1).default('ulexpress.events'),
});

export type UserEnv = z.infer<typeof userEnvSchema>;

export function loadUserEnv(): UserEnv {
  return parseEnv(userEnvSchema);
}
