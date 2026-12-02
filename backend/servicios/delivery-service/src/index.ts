import { createLogger, OutboxDispatcher, RabbitMqClient, startConsumer } from '@ulexpress/shared';
import { z } from 'zod';
import { loadDeliveryEnv } from './config/env';
import { createDeliveryApp } from './app';
import { CourierService } from './application/services/courier.service';
import { DeliveryService } from './application/services/delivery.service';
import { OfferService } from './application/services/offer.service';
import { createDeliveryDb } from './infrastructure/database/knex';
import {
  OtpValidatorWithDevFallback,
  RestOrderOtpValidatorAdapter,
} from './infrastructure/otp/rest-order-otp-validator.adapter';
import {
  KnexCourierRepository,
  KnexCourierRoleSyncRepository,
  KnexDeliveryRepository,
  KnexDeliveryRequestRepository,
  KnexOfferRepository,
} from './infrastructure/repositories/knex-delivery.repository';

async function bootstrap() {
  const env = loadDeliveryEnv();
  const logger = createLogger('delivery-service', env.LOG_LEVEL);
  const db = createDeliveryDb(env);
  const rabbit = new RabbitMqClient(env.RABBITMQ_URL, env.RABBITMQ_EXCHANGE, logger);

  try {
    await rabbit.connect();
  } catch (err) {
    logger.warn('RabbitMQ not ready at startup; outbox will retry', {
      error: err instanceof Error ? err.message : 'Unknown error',
    });
  }

  const outboxDispatcher = new OutboxDispatcher(db, rabbit, logger);
  outboxDispatcher.start();

  // Barrido de expiración: PENDING vencidas -> EXPIRED (con auditoría).
  const offerRepoForSweep = new KnexOfferRepository(db);
  const expirySweep = setInterval(() => {
    offerRepoForSweep
      .expireOverdue(new Date())
      .then((ids) => {
        if (ids.length > 0) logger.info('Delivery offers expired', { count: ids.length, ids });
      })
      .catch((err) =>
        logger.error('Offer expiry sweep failed', {
          error: err instanceof Error ? err.message : 'Unknown error',
        }),
      );
  }, env.OFFER_EXPIRY_SWEEP_SECONDS * 1000);

  const courierRepo = new KnexCourierRepository(db);
  const offerRepo = new KnexOfferRepository(db);
  const deliveryRepo = new KnexDeliveryRepository(db);

  const courierService = new CourierService(courierRepo);
  const offerService = new OfferService(courierRepo, offerRepo);
  const deliveryService = new DeliveryService(
    deliveryRepo,
    courierRepo,
    new OtpValidatorWithDevFallback(
      new RestOrderOtpValidatorAdapter(env.ORDER_SERVICE_URL, env.JWT_SECRET),
      env.DEV_STATIC_OTP,
      logger,
    ),
    env.OTP_MAX_ATTEMPTS,
  );
  if (env.DEV_STATIC_OTP) {
    logger.warn('DEV ONLY: DEV_STATIC_OTP activo como fallback para entregas sin pedido real');
  }

  // Consumidor de order.ready_for_delivery (RF3.8): crea entrega + oferta.
  const requestRepo = new KnexDeliveryRequestRepository(db);
  const placeSchema = z.object({
    label: z.string(),
    building: z.string(),
    latitude: z.number(),
    longitude: z.number(),
  });
  const readySchema = z.object({
    orderId: z.string().min(1),
    buyerId: z.string().min(1),
    pickup: placeSchema,
    dropoff: placeSchema,
    distanceMeters: z.number().int().nonnegative(),
    estimatedMinutes: z.number().int().positive(),
    compensationCents: z.number().int().nonnegative(),
  });
  let stopConsumer: (() => Promise<void>) | null = null;
  let stopUserConsumer: (() => Promise<void>) | null = null;
  const roleSync = new KnexCourierRoleSyncRepository(db);
  const roleSchema = z.object({ userId: z.string().min(1), courierEnabled: z.boolean() });
  try {
    stopConsumer = await startConsumer(
      env.RABBITMQ_URL,
      env.RABBITMQ_EXCHANGE,
      logger,
      { queue: 'delivery-service.order-events', bindingKeys: ['order.ready_for_delivery'] },
      async (event) => {
        const data = readySchema.parse(event.data);
        const result = await requestRepo.createFromOrderEvent(
          event.eventId,
          data,
          env.OFFER_TTL_MINUTES,
        );
        logger.info('order.ready_for_delivery processed', { eventId: event.eventId, ...result });
      },
    );
    // user.courier_role_updated: revocar COURIER deshabilita el perfil aunque el JWT siga vigente.
    stopUserConsumer = await startConsumer(
      env.RABBITMQ_URL,
      env.RABBITMQ_EXCHANGE,
      logger,
      { queue: 'delivery-service.user-events', bindingKeys: ['user.courier_role_updated'] },
      async (event) => {
        const data = roleSchema.parse(event.data);
        const applied = await roleSync.applyCourierRoleUpdate(
          event.eventId,
          data.userId,
          data.courierEnabled,
        );
        logger.info('user.courier_role_updated processed', { eventId: event.eventId, applied });
      },
    );
  } catch (err) {
    logger.warn('Consumer not started (RabbitMQ unavailable)', {
      error: err instanceof Error ? err.message : 'Unknown error',
    });
  }

  const app = createDeliveryApp({
    jwtSecret: env.JWT_SECRET,
    courierService,
    offerService,
    deliveryService,
    logger,
    healthChecks: [
      {
        name: 'postgres',
        check: async () => {
          await db.raw('SELECT 1');
          return true;
        },
      },
      {
        name: 'rabbitmq',
        check: async () => rabbit.isConnected(),
      },
    ],
  });

  const server = app.listen(env.PORT, () => {
    logger.info('delivery-service listening', { port: env.PORT });
  });

  const shutdown = async () => {
    outboxDispatcher.stop();
    clearInterval(expirySweep);
    server.close();
    if (stopConsumer) await stopConsumer();
    if (stopUserConsumer) await stopUserConsumer();
    await rabbit.close();
    await db.destroy();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

bootstrap().catch((err) => {
  console.error('Fatal error starting delivery-service:', err);
  process.exit(1);
});
