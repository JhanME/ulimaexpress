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

  // Correo de códigos (verificación / recuperación). docker-compose pasa "" si no se definen.
  MAIL_TRANSPORT: optionalString(z.enum(['smtp', 'console', 'disabled']).optional()),
  SMTP_HOST: optionalString(z.string().optional()),
  SMTP_PORT: optionalString(z.coerce.number().int().positive().default(587)),
  SMTP_SECURE: optionalString(
    z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
  ),
  SMTP_USER: optionalString(z.string().optional()),
  SMTP_PASSWORD: optionalString(z.string().optional()),
  SMTP_FROM: optionalString(z.string().optional()),
});

function optionalString<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), schema);
}

export type MailTransport = 'smtp' | 'console' | 'disabled';

export type UserEnv = z.infer<typeof userEnvSchema> & { MAIL_TRANSPORT_RESOLVED: MailTransport };

export function loadUserEnv(): UserEnv {
  const env = parseEnv(userEnvSchema);
  const transport: MailTransport = env.MAIL_TRANSPORT ?? (env.SMTP_HOST ? 'smtp' : 'disabled');

  if (transport === 'console' && env.NODE_ENV !== 'development') {
    // Nunca imprimir códigos fuera de desarrollo.
    throw new Error('MAIL_TRANSPORT=console solo esta permitido con NODE_ENV=development.');
  }
  if (transport === 'smtp') {
    const missing = (['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM'] as const).filter(
      (k) => !env[k],
    );
    if (missing.length > 0) {
      throw new Error(`MAIL_TRANSPORT=smtp requiere: ${missing.join(', ')}.`);
    }
  }
  return { ...env, MAIL_TRANSPORT_RESOLVED: transport };
}
