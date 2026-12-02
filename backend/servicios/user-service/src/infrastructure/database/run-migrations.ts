import { createLogger } from '@ulexpress/shared';
import { loadUserEnv } from '../../config/env';
import { createUserDb } from './knex';

async function run() {
  const env = loadUserEnv();
  const logger = createLogger('user-service-migrations', env.LOG_LEVEL);
  const db = createUserDb(env);

  try {
    await db.migrate.latest();
    if (env.NODE_ENV !== 'production') {
      await db.seed.run();
    }
    logger.info('User migrations completed');
  } finally {
    await db.destroy();
  }
}

run().catch((err) => {
  console.error('Migration failed:', err instanceof Error ? err.message : 'Unknown');
  process.exit(1);
});
