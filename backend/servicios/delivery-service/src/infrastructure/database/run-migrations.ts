import { createLogger } from '@ulexpress/shared';
import { loadDeliveryEnv } from '../../config/env';
import { createDeliveryDb } from './knex';

async function run() {
  const env = loadDeliveryEnv();
  const logger = createLogger('delivery-service-migrations', env.LOG_LEVEL);
  const db = createDeliveryDb(env);

  try {
    await db.migrate.latest();
    if (env.NODE_ENV !== 'production') {
      // ESC-18: si otra instancia tiene el lease de escritor vigente, esta no siembra datos (los
      // seeds no pasan por el fencing token).
      const lease = await db('service_leases')
        .where({ name: 'delivery-writer' })
        .whereNot({ holder: env.INSTANCE_ID })
        .where('expires_at', '>', db.fn.now())
        .first();
      if (lease) {
        logger.info('Seeds skipped: another instance holds the writer lease', {
          holder: lease.holder,
        });
      } else {
        await db.seed.run();
      }
    }
    logger.info('Delivery migrations completed');
  } finally {
    await db.destroy();
  }
}

run().catch((err) => {
  console.error('Migration failed:', err instanceof Error ? err.message : 'Unknown');
  process.exit(1);
});
