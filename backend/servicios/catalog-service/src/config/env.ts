import { z } from 'zod';
import { parseEnv } from '@ulexpress/shared';

const catalogEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3004),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  JWT_SECRET: z.string().min(16),
  DB_HOST: z.string().min(1).default('localhost'),
  DB_PORT: z.coerce.number().int().positive().default(5432),
  DB_NAME: z.string().min(1).default('ulexpress'),
  DB_USER: z.string().min(1).default('catalog_svc'),
  DB_PASSWORD: z.string().min(1).default('catalog_svc_dev_pass'),
  DB_SCHEMA: z.string().min(1).default('esquema_catalogo'),
  RABBITMQ_URL: z.string().min(1).default('amqp://ulexpress:ulexpress_dev_pass@localhost:5672'),
  RABBITMQ_EXCHANGE: z.string().min(1).default('ulexpress.events'),
  USER_SERVICE_URL: z.string().url().default('http://localhost:3002'),
  CAFETERIA_TIMEZONE: z.string().min(1).default('America/Lima'),
});

export type CatalogEnv = z.infer<typeof catalogEnvSchema>;

export function loadCatalogEnv(): CatalogEnv {
  return parseEnv(catalogEnvSchema);
}
