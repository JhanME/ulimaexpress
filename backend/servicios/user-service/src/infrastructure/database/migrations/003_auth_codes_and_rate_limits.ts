import { Knex } from 'knex';

/**
 * RF1.2 / RF1.3 / RF1.11:
 * - verification_tokens pasa a guardar códigos de un solo uso por propósito (verificación de correo
 *   o recuperación de contraseña) con contador y máximo de intentos. Columnas existentes:
 *   token_hash = codeHash, used_at = consumedAt, created_at = lastSentAt (cada envío es un código nuevo).
 * - auth_rate_limit_events: eventos para limitar login fallido (por IP y por correo), reenvíos y
 *   solicitudes de recuperación. La clave se guarda como hash: no contiene el correo ni la IP en claro.
 * - Unicidad del correo sin distinguir mayúsculas.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('verification_tokens', (t) => {
    t.string('purpose', 32).notNullable().defaultTo('EMAIL_VERIFICATION');
    t.integer('attempts').notNullable().defaultTo(0);
    t.integer('max_attempts').notNullable().defaultTo(5);
    t.index(['user_id', 'purpose', 'created_at'], 'idx_verification_tokens_user_purpose');
  });
  // Los códigos previos a esta migración se buscaban solo por código: se invalidan.
  await knex('verification_tokens').whereNull('used_at').update({ used_at: knex.fn.now() });

  await knex.schema.createTable('auth_rate_limit_events', (t) => {
    t.bigIncrements('id').primary();
    t.string('scope', 40).notNullable();
    t.string('key_hash', 64).notNullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['scope', 'key_hash', 'created_at'], 'idx_auth_rate_limit_lookup');
    t.index(['created_at'], 'idx_auth_rate_limit_created');
  });

  await knex.raw('CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_lower ON users (lower(email))');
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP INDEX IF EXISTS uq_users_email_lower');
  await knex.schema.dropTableIfExists('auth_rate_limit_events');
  await knex.schema.alterTable('verification_tokens', (t) => {
    t.dropIndex(['user_id', 'purpose', 'created_at'], 'idx_verification_tokens_user_purpose');
    t.dropColumn('max_attempts');
    t.dropColumn('attempts');
    t.dropColumn('purpose');
  });
}
