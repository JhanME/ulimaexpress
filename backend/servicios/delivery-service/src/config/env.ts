import { z } from 'zod';
import { parseEnv } from '@ulexpress/shared';
import { SearchPolicy } from '../domain/search-policy';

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
   * RF4.3 / T-REP-07: búsqueda por rondas. Radio de la ronda n = min(INITIAL + (n-1)*STEP, MAX).
   * Al vencer la ronda OFFER_MAX_ROUNDS sin aceptación, la entrega pasa a SIN_REPARTIDOR.
   */
  OFFER_MAX_ROUNDS: z.coerce.number().int().min(1).max(10).default(3),
  OFFER_INITIAL_RADIUS_METERS: z.coerce.number().int().positive().default(500),
  OFFER_RADIUS_STEP_METERS: z.coerce.number().int().nonnegative().default(500),
  OFFER_MAX_RADIUS_METERS: z.coerce.number().int().positive().default(1500),
  /** Ubicación vigente del repartidor (RF4.3): antigüedad máxima de PUT /couriers/me/location. */
  COURIER_LOCATION_MAX_AGE_SECONDS: z.coerce.number().int().min(30).default(900),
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

export function searchPolicyFromEnv(env: DeliveryEnv): SearchPolicy {
  return {
    maxRounds: env.OFFER_MAX_ROUNDS,
    initialRadiusMeters: env.OFFER_INITIAL_RADIUS_METERS,
    radiusStepMeters: env.OFFER_RADIUS_STEP_METERS,
    maxRadiusMeters: env.OFFER_MAX_RADIUS_METERS,
    offerTtlMinutes: env.OFFER_TTL_MINUTES,
    locationMaxAgeSeconds: env.COURIER_LOCATION_MAX_AGE_SECONDS,
  };
}

export function loadDeliveryEnv(): DeliveryEnv {
  const env = parseEnv(deliveryEnvSchema);
  if (env.OFFER_MAX_RADIUS_METERS < env.OFFER_INITIAL_RADIUS_METERS) {
    throw new Error('OFFER_MAX_RADIUS_METERS no puede ser menor que OFFER_INITIAL_RADIUS_METERS.');
  }
  if (env.NODE_ENV === 'production' && env.DEV_STATIC_OTP) {
    throw new Error('DEV_STATIC_OTP esta prohibido en produccion.');
  }
  return env;
}
