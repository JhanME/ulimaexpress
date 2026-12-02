import knex, { Knex } from 'knex';
import { createMigrationSource } from '@ulexpress/shared';
import { CatalogEnv } from '../../config/env';

export function createCatalogKnexConfig(env: CatalogEnv): Knex.Config {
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
      max: 10,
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

export function createCatalogDb(env: CatalogEnv): Knex {
  return knex(createCatalogKnexConfig(env));
}
