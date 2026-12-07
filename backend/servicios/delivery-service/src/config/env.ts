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
  /**
   * ESC-18 (redundancia pasiva, ADR 4.4 decisión 4). Solo la instancia con el lease de escritor
   * escribe y ejecuta las tareas de fondo. `primary` toma un lease vencido de inmediato; `standby`
   * espera además STANDBY_TAKEOVER_GRACE_MS, así el principal tiene prioridad al arrancar.
   */
  INSTANCE_ROLE: z.enum(['primary', 'standby']).default('primary'),
  /** Nombre que identifica a la instancia en logs, en el lease y en X-Delivery-Instance. */
  INSTANCE_ID: z.string().min(1).default('delivery-primary'),
  /** Puerto que solo está abierto mientras la instancia tiene el lease (escrituras vía gateway). */
  WRITER_PORT: z.coerce.number().int().positive().default(3013),
  LEASE_TTL_MS: z.coerce.number().int().min(2000).default(6000),
  LEASE_RENEW_MS: z.coerce.number().int().min(200).default(1000),
  STANDBY_TAKEOVER_GRACE_MS: z.coerce.number().int().min(0).default(2000),
});

export type DeliveryEnv = z.infer<typeof deliveryEnvSchema>;

export function loadDeliveryEnv(): DeliveryEnv {
  const env = parseEnv(deliveryEnvSchema);
  if (env.NODE_ENV === 'production' && env.DEV_STATIC_OTP) {
    throw new Error('DEV_STATIC_OTP esta prohibido en produccion.');
  }
  return env;
}
