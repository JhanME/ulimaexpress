import knex, { Knex } from 'knex';
import { createMigrationSource } from '@ulexpress/shared';
import { DeliveryEnv } from '../../config/env';

export function createDeliveryKnexConfig(env: DeliveryEnv): Knex.Config {
  return {
    client: 'pg',
    connection: {
      host: env.DB_HOST,
      port: env.DB_PORT,
      database: env.DB_NAME,
      user: env.DB_USER,
      password: env.DB_PASSWORD,
    },
    searchPath: [env.DB_SCHEMA],
    pool: {
      min: 2,
      max: 15,
    },
    migrations: {
      tableName: 'knex_migrations',
      schemaName: env.DB_SCHEMA,
      migrationSource: createMigrationSource(__dirname + '/migrations'),
    },
    seeds: {
      directory: __dirname + '/seeds',
      loadExtensions: [__filename.endsWith('.ts') ? '.ts' : '.js'],
    },
  };
}

/**
 * `fencedInstanceId`: las conexiones de la app se identifican en PostgreSQL para que el trigger
 * `enforce_write_fence` exija el fencing token en cada escritura (ESC-18). Las migraciones y las
 * pruebas no lo pasan.
 */
export function createDeliveryDb(env: DeliveryEnv, opts: { fencedInstanceId?: string } = {}): Knex {
  const config = createDeliveryKnexConfig(env);
  const instanceId = opts.fencedInstanceId;
  if (instanceId) {
    config.pool = {
      ...config.pool,
      afterCreate: (
        conn: { query: (sql: string, params: unknown[], cb: (err: Error | null) => void) => void },
        done: (err: Error | null, conn: unknown) => void,
      ) => {
        conn.query("SELECT set_config('ulexpress.instance_id', $1, false)", [instanceId], (err) =>
          done(err, conn),
        );
      },
    };
  }
  return knex(config);
}
