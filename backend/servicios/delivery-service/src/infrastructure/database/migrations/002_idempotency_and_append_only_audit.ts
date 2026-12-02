import { Knex } from 'knex';
import { APPEND_ONLY_FUNCTION_SQL, appendOnlyTriggerSql } from '@ulexpress/shared';

/**
 * ADR de aceptación exclusiva:
 * - `idempotency_keys`: un reintento con la misma Idempotency-Key devuelve el resultado anterior.
 * - `audit_logs` append-only: PostgreSQL rechaza UPDATE/DELETE mediante trigger.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('idempotency_keys', (t) => {
    t.string('user_id', 64).notNullable();
    t.string('scope', 64).notNullable();
    t.string('idempotency_key', 128).notNullable();
    t.string('resource_id', 64).notNullable();
    t.integer('response_status').notNullable();
    t.jsonb('response_body').notNullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.primary(['user_id', 'scope', 'idempotency_key']);
  });

  await knex.raw(APPEND_ONLY_FUNCTION_SQL);
  await knex.raw(appendOnlyTriggerSql('audit_logs'));
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP TRIGGER IF EXISTS trg_audit_logs_append_only ON audit_logs');
  await knex.raw('DROP FUNCTION IF EXISTS forbid_audit_mutation()');
  await knex.schema.dropTableIfExists('idempotency_keys');
}
