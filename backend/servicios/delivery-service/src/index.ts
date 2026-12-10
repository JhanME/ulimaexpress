import http from 'http';
import {
  createLogger,
  OutboxDispatcher,
  RabbitMqClient,
  startConsumerWithRetry,
} from '@ulexpress/shared';
import { z } from 'zod';
import { loadDeliveryEnv, searchPolicyFromEnv } from './config/env';
import { createDeliveryApp } from './app';
import { CourierService } from './application/services/courier.service';
import { DeliveryService } from './application/services/delivery.service';
import { OfferService } from './application/services/offer.service';
import { createDeliveryDb } from './infrastructure/database/knex';
import { LEASE_NAME } from './infrastructure/database/migrations/004_writer_lease_and_fencing';
import { WriteTx, WriterLease } from './infrastructure/lease/writer-lease';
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
  // Las conexiones se identifican ante el trigger de fencing (ESC-18).
  const db = createDeliveryDb(env, { fencedInstanceId: env.INSTANCE_ID });
  const rabbit = new RabbitMqClient(env.RABBITMQ_URL, env.RABBITMQ_EXCHANGE, logger);
  logger.info('delivery-service instance role', {
    instance: env.INSTANCE_ID,
    role: env.INSTANCE_ROLE,
  });

  try {
    await rabbit.connect();
  } catch (err) {
    logger.warn('RabbitMQ not ready at startup; outbox will retry', {
      error: err instanceof Error ? err.message : 'Unknown error',
    });
  }

  // --- Escritor único (ADR 4.4 decisión 4) --------------------------------------------------
  // Las escrituras HTTP, el Outbox, el barrido de ofertas y los consumidores solo corren mientras
  // esta instancia tiene el lease. Cada transacción lleva el fencing token y PostgreSQL rechaza
  // las de un dueño anterior.
  // eslint-disable-next-line prefer-const
  let lease: WriterLease;
  const tx: WriteTx = (fn) => lease.transaction(fn);

  const courierRepo = new KnexCourierRepository(db, tx);
  const searchPolicy = searchPolicyFromEnv(env);
  const offerRepo = new KnexOfferRepository(db, tx, searchPolicy);
  const deliveryRepo = new KnexDeliveryRepository(db, tx);
  const requestRepo = new KnexDeliveryRequestRepository(db, tx);
  const roleSync = new KnexCourierRoleSyncRepository(db, tx);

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

  const outboxDispatcher = new OutboxDispatcher(db, rabbit, logger, 2000, tx);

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
  const roleSchema = z.object({ userId: z.string().min(1), courierEnabled: z.boolean() });

  let expirySweep: NodeJS.Timeout | null = null;
  let stopConsumers: Array<() => Promise<void>> = [];

  const startBackgroundTasks = () => {
    if (expirySweep) return; // ya activas
    outboxDispatcher.start();
    // Barrido de expiración: PENDING vencidas -> EXPIRED (con auditoría).
    expirySweep = setInterval(() => {
      offerRepo
        .expireOverdue(new Date())
        .then((r) => {
          if (r.expired.length > 0) {
            logger.info('Delivery offers expired', { count: r.expired.length, ids: r.expired });
          }
          for (const round of r.roundsOpened) logger.info('Delivery offer round opened', round);
          for (const done of r.exhausted) logger.info('Delivery without courier (rounds exhausted)', done);
        })
        .catch((err) =>
          logger.error('Offer expiry sweep failed', {
            error: err instanceof Error ? err.message : 'Unknown error',
          }),
        );
    }, env.OFFER_EXPIRY_SWEEP_SECONDS * 1000);
    // Consumidores idempotentes por eventId (inbox_events): si un mensaje se procesa dos veces
    // durante un traspaso, el segundo no tiene efecto.
    stopConsumers = [
      // order.ready_for_delivery (RF3.8): crea entrega + oferta.
      startConsumerWithRetry(
        env.RABBITMQ_URL,
        env.RABBITMQ_EXCHANGE,
        logger,
        { queue: 'delivery-service.order-events', bindingKeys: ['order.ready_for_delivery'] },
        async (event) => {
          const data = readySchema.parse(event.data);
          const result = await requestRepo.createFromOrderEvent(
            event.eventId,
            data,
            searchPolicy,
          );
          logger.info('order.ready_for_delivery processed', { eventId: event.eventId, ...result });
        },
      ),
      // user.courier_role_updated: revocar COURIER deshabilita el perfil aunque el JWT siga vigente.
      startConsumerWithRetry(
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
      ),
    ];
    logger.info('Background tasks started (writer)', { instance: env.INSTANCE_ID });
  };

  const stopBackgroundTasks = async () => {
    if (!expirySweep) return;
    outboxDispatcher.stop();
    clearInterval(expirySweep);
    expirySweep = null;
    const stops = stopConsumers;
    stopConsumers = [];
    await Promise.all(stops.map((s) => s().catch(() => undefined)));
    logger.info('Background tasks stopped', { instance: env.INSTANCE_ID });
  };

  const app = createDeliveryApp({
    jwtSecret: env.JWT_SECRET,
    courierService,
    offerService,
    deliveryService,
    logger,
    instance: {
      id: env.INSTANCE_ID,
      role: env.INSTANCE_ROLE,
      lease: { isHolder: () => lease.isHolder(), state: () => lease.state() },
    },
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
        check: () => rabbit.ensureConnected(),
      },
    ],
  });

  // Puerto de lecturas: siempre abierto.
  const server = app.listen(env.PORT, () => {
    logger.info('delivery-service listening', {
      port: env.PORT,
      instance: env.INSTANCE_ID,
      role: env.INSTANCE_ROLE,
    });
  });

  // Puerto de escritor: abierto SOLO con el lease. El gateway manda las escrituras aquí; en la
  // instancia sin lease la conexión se rechaza antes de enviar nada, así nginx puede probar la otra
  // sin reproducir un POST/PATCH ya entregado.
  let writerServer: http.Server | null = null;
  const openWriterPort = () =>
    new Promise<void>((resolve) => {
      if (writerServer) return resolve();
      const srv = http.createServer(app);
      srv.once('error', (err) => {
        logger.error('Writer port failed', { error: err.message });
        writerServer = null;
        resolve();
      });
      srv.listen(env.WRITER_PORT, () => {
        writerServer = srv;
        logger.info('Writer port open', { port: env.WRITER_PORT, instance: env.INSTANCE_ID });
        resolve();
      });
    });
  const closeWriterPort = () =>
    new Promise<void>((resolve) => {
      const srv = writerServer;
      writerServer = null;
      if (!srv) return resolve();
      srv.close(() => resolve());
      srv.closeIdleConnections();
      logger.info('Writer port closed', { port: env.WRITER_PORT, instance: env.INSTANCE_ID });
    });

  lease = new WriterLease(db, logger, {
    name: LEASE_NAME,
    instanceId: env.INSTANCE_ID,
    ttlMs: env.LEASE_TTL_MS,
    renewMs: env.LEASE_RENEW_MS,
    takeoverGraceMs: env.INSTANCE_ROLE === 'standby' ? env.STANDBY_TAKEOVER_GRACE_MS : 0,
    onAcquire: async () => {
      startBackgroundTasks();
      await openWriterPort();
    },
    onLose: async () => {
      await closeWriterPort();
      await stopBackgroundTasks();
    },
  });
  lease.start();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Orden: dejar de aceptar escrituras, terminar las en curso y soltar el lease para que la otra
    // instancia lo tome sin esperar al vencimiento.
    await lease.stop();
    await closeWriterPort();
    await stopBackgroundTasks();
    await lease.release();
    server.close();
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
