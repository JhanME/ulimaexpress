import { createLogger, OutboxDispatcher, RabbitMqClient } from '@ulexpress/shared';
import { loadCatalogEnv } from './config/env';
import { createCatalogApp } from './app';
import { CatalogService } from './application/services/catalog.service';
import { createCatalogDb } from './infrastructure/database/knex';
import { RestUserDirectoryClient } from './infrastructure/clients/rest-user-directory.client';
import {
  KnexCafeteriaRepository,
  KnexCategoryRepository,
  KnexProductRepository,
} from './infrastructure/repositories/knex-catalog.repository';

async function bootstrap() {
  const env = loadCatalogEnv();
  const logger = createLogger('catalog-service', env.LOG_LEVEL);
  const db = createCatalogDb(env);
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

  const catalog = new CatalogService(
    new KnexCafeteriaRepository(db),
    new KnexCategoryRepository(db),
    new KnexProductRepository(db),
    new RestUserDirectoryClient(env.USER_SERVICE_URL, env.JWT_SECRET),
    env.CAFETERIA_TIMEZONE,
  );

  const app = createCatalogApp({
    jwtSecret: env.JWT_SECRET,
    catalog,
    logger,
    healthChecks: [
      {
        name: 'postgres',
        check: async () => {
          await db.raw('SELECT 1');
          return true;
        },
      },
      { name: 'rabbitmq', check: async () => rabbit.isConnected() },
    ],
  });

  const server = app.listen(env.PORT, () => {
    logger.info('catalog-service listening', { port: env.PORT });
  });

  const shutdown = async () => {
    outboxDispatcher.stop();
    server.close();
    await rabbit.close();
    await db.destroy();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

bootstrap().catch((err) => {
  console.error('Fatal error starting catalog-service:', err);
  process.exit(1);
});
