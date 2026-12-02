import { z } from 'zod';
import { parseEnv } from '@ulexpress/shared';

const deliveryEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3003),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  JWT_SECRET: z.string().min(16),
  DB_HOST: z.string().min(1).default('localhost'),
  DB_PORT: z.coerce.number().int().positive().default(5432),
  DB_NAME: z.string().min(1).default('ulexpress'),
  DB_USER: z.string().min(1).default('delivery_svc'),
  DB_PASSWORD: z.string().min(1).default('delivery_svc_dev_pass'),
  DB_SCHEMA: z.string().min(1).default('esquema_reparto'),
  RABBITMQ_URL: z.string().min(1).default('amqp://ulexpress:ulexpress_dev_pass@localhost:5672'),
  RABBITMQ_EXCHANGE: z.string().min(1).default('ulexpress.events'),
  /** Validación real del OTP: REST hacia order-service (Fase 3). */
  ORDER_SERVICE_URL: z.string().url().default('http://localhost:3005'),
  /**
   * SOLO DESARROLLO: OTP estático 482913 para entregas sembradas que no tienen pedido real
   * en order-service. Se ignora si el pedido existe; prohibido con NODE_ENV=production.
   */
  // Vacío equivale a no definido (así se desactiva en docker-compose.prod.yml).
  DEV_STATIC_OTP: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .regex(/^[0-9]{6}$/)
      .optional(),
  ),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  OFFER_EXPIRY_SWEEP_SECONDS: z.coerce.number().int().min(5).default(30),
  OFFER_TTL_MINUTES: z.coerce.number().int().positive().default(30),
});

export type DeliveryEnv = z.infer<typeof deliveryEnvSchema>;

export function loadDeliveryEnv(): DeliveryEnv {
  const env = parseEnv(deliveryEnvSchema);
  if (env.NODE_ENV === 'production' && env.DEV_STATIC_OTP) {
    throw new Error('DEV_STATIC_OTP esta prohibido en produccion.');
  }
  return env;
}
