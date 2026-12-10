import {
  createLogger,
  OutboxDispatcher,
  RabbitMqClient,
  startConsumerWithRetry,
} from '@ulexpress/shared';
import { loadOrderEnv } from './config/env';
import { createOrderApp } from './app';
import { OrderService } from './application/services/order.service';
import { createOrderDb } from './infrastructure/database/knex';
import { RestCatalogClient } from './infrastructure/clients/rest-catalog.client';
import { FakeDeterministicPaymentGateway } from './infrastructure/payment/fake-payment-gateway';
import { DeliveryCodeCipher } from './infrastructure/security/delivery-code';
import {
  KnexCartRepository,
  KnexDeliveryPointRepository,
  KnexOrderRepository,
} from './infrastructure/repositories/knex-order.repository';

async function bootstrap() {
  const env = loadOrderEnv();
  const logger = createLogger('order-service', env.LOG_LEVEL);
  const db = createOrderDb(env);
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

  const orders = new OrderService(
    new KnexCartRepository(db),
    new KnexOrderRepository(db),
    new KnexDeliveryPointRepository(db),
    new RestCatalogClient(env.CATALOG_SERVICE_URL, env.JWT_SECRET),
    new FakeDeterministicPaymentGateway(),
    new DeliveryCodeCipher(env.OTP_ENCRYPTION_KEY),
    {
      serviceFeeCents: env.SERVICE_FEE_CENTS,
      deliveryBaseFeeCents: env.DELIVERY_BASE_FEE_CENTS,
      deliveryBaseMeters: env.DELIVERY_BASE_METERS,
      deliveryFeePer100mCents: env.DELIVERY_FEE_PER_100M_CENTS,
      deliveryFeeMaxCents: env.DELIVERY_FEE_MAX_CENTS,
    },
    {
      paymentWindowMinutes: env.PAYMENT_WINDOW_MINUTES,
      webhookSecret: env.PAYMENT_WEBHOOK_SECRET,
      otpMaxAttempts: env.OTP_MAX_ATTEMPTS,
    },
  );

  // Consumidor idempotente de Reparto:
  // - delivery.delivered -> pedido COMPLETADO
  // - delivery.sin_repartidor (RF4.10) -> se registra; Pedidos decide esperar, PICK-UP o cancelar
  // Reintenta hasta que RabbitMQ acepte conexiones y se reconecta si la conexión cae.
  const stopConsumer: (() => Promise<void>) | null = startConsumerWithRetry(
    env.RABBITMQ_URL,
    env.RABBITMQ_EXCHANGE,
    logger,
    {
      queue: 'order-service.delivery-events',
      bindingKeys: ['delivery.delivered', 'delivery.sin_repartidor'],
    },
    async (event) => {
      if (event.eventType === 'delivery.sin_repartidor') {
        const done = await orders.handleDeliveryNoCourier(event.eventId, event.data);
        logger.info('delivery.sin_repartidor processed', { eventId: event.eventId, applied: done });
        return;
      }
      const done = await orders.handleDeliveryDelivered(event.eventId, event.data);
      logger.info('delivery.delivered processed', { eventId: event.eventId, applied: done });
    },
  );

  // Expira pedidos PENDIENTE_PAGO fuera de la ventana (RF3.4: 7 minutos)
  const expiryTimer = setInterval(() => {
    orders.expireOverdue().catch((err) =>
      logger.warn('Expiry sweep failed', {
        error: err instanceof Error ? err.message : 'Unknown',
      }),
    );
  }, 30_000);
  expiryTimer.unref();

  const app = createOrderApp({
    jwtSecret: env.JWT_SECRET,
    orders,
    logger,
    healthChecks: [
      {
        name: 'postgres',
        check: async () => {
          await db.raw('SELECT 1');
          return true;
        },
      },
      { name: 'rabbitmq', check: () => rabbit.ensureConnected() },
    ],
  });

  const server = app.listen(env.PORT, () =>
    logger.info('order-service listening', { port: env.PORT }),
  );

  const shutdown = async () => {
    clearInterval(expiryTimer);
    outboxDispatcher.stop();
    server.close();
    if (stopConsumer) await stopConsumer();
    await rabbit.close();
    await db.destroy();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

bootstrap().catch((err) => {
  console.error('Fatal error starting order-service:', err);
  process.exit(1);
});
