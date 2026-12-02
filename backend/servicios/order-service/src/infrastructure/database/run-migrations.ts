import { createLogger } from '@ulexpress/shared';
import { loadOrderEnv } from '../../config/env';
import { createOrderDb } from './knex';

async function run() {
  const env = loadOrderEnv();
  const logger = createLogger('order-service-migrations', env.LOG_LEVEL);
  const db = createOrderDb(env);

  try {
    await db.migrate.latest();
    if (env.NODE_ENV !== 'production') {
      await db.seed.run();
    }
    logger.info('Order migrations completed');
  } finally {
    await db.destroy();
  }
}

run().catch((err) => {
  console.error('Migration failed:', err instanceof Error ? err.message : 'Unknown');
  process.exit(1);
});
