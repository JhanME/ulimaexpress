import { createLogger } from '@ulexpress/shared';
import { loadCatalogEnv } from '../../config/env';
import { createCatalogDb } from './knex';

async function run() {
  const env = loadCatalogEnv();
  const logger = createLogger('catalog-service-migrations', env.LOG_LEVEL);
  const db = createCatalogDb(env);

  try {
    await db.migrate.latest();
    if (env.NODE_ENV !== 'production') {
      await db.seed.run();
    }
    logger.info('Catalog migrations completed');
  } finally {
    await db.destroy();
  }
}

run().catch((err) => {
  console.error('Migration failed:', err instanceof Error ? err.message : 'Unknown');
  process.exit(1);
});
