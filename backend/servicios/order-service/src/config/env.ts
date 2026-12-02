import { z } from 'zod';
import { parseEnv } from '@ulexpress/shared';

const orderEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3005),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  JWT_SECRET: z.string().min(16),
  DB_HOST: z.string().min(1).default('localhost'),
  DB_PORT: z.coerce.number().int().positive().default(5432),
  DB_NAME: z.string().min(1).default('ulexpress'),
  DB_USER: z.string().min(1).default('order_svc'),
  DB_PASSWORD: z.string().min(1).default('order_svc_dev_pass'),
  DB_SCHEMA: z.string().min(1).default('esquema_pedidos'),
  RABBITMQ_URL: z.string().min(1).default('amqp://ulexpress:ulexpress_dev_pass@localhost:5672'),
  RABBITMQ_EXCHANGE: z.string().min(1).default('ulexpress.events'),
  CATALOG_SERVICE_URL: z.string().url().default('http://localhost:3004'),
  PAYMENT_WINDOW_MINUTES: z.coerce.number().int().positive().default(7),
  SERVICE_FEE_CENTS: z.coerce.number().int().min(0).default(50),
  DELIVERY_BASE_FEE_CENTS: z.coerce.number().int().min(0).default(300),
  DELIVERY_BASE_METERS: z.coerce.number().int().min(0).default(300),
  DELIVERY_FEE_PER_100M_CENTS: z.coerce.number().int().min(0).default(50),
  DELIVERY_FEE_MAX_CENTS: z.coerce.number().int().min(0).default(700),
  PAYMENT_WEBHOOK_SECRET: z.string().min(16),
  /** Clave para cifrar el OTP visible al comprador (AES-256-GCM, derivada por SHA-256). */
  OTP_ENCRYPTION_KEY: z.string().min(32),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
});

export type OrderEnv = z.infer<typeof orderEnvSchema>;

export function loadOrderEnv(): OrderEnv {
  return parseEnv(orderEnvSchema);
}
