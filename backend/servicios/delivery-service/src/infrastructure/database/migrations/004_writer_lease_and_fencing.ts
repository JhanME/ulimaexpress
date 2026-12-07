import { Knex } from 'knex';

/**
 * ESC-18 / ADR 4.4 decisión 4: lease de escritor único con fencing token.
 *
 * - `service_leases`: una fila por recurso. `fencing_token` solo crece: cada cambio de dueño lo
 *   incrementa.
 * - `enforce_write_fence()`: trigger BEFORE (por sentencia) en todas las tablas del esquema. Si la
 *   sesión es de una instancia de la app (`ulexpress.instance_id` definido por el pool), exige que la
 *   transacción declare `ulexpress.fencing_token` y que coincida con el lease vigente de esa
 *   instancia. `FOR SHARE` sobre la fila del lease impide que otra instancia lo tome a mitad de una
 *   escritura. Las sesiones sin `instance_id` (migraciones, seeds, pruebas, psql de operación) no
 *   se fencean.
 */
export const LEASE_NAME = 'delivery-writer';
const EXCLUDED = new Set(['service_leases', 'knex_migrations', 'knex_migrations_lock']);

async function schemaTables(knex: Knex): Promise<{ schema: string; tables: string[] }> {
  const schema = String((await knex.raw('SELECT current_schema() AS s')).rows[0].s);
  const rows = (
    await knex.raw(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [schema],
    )
  ).rows as Array<{ table_name: string }>;
  return { schema, tables: rows.map((r) => r.table_name).filter((t) => !EXCLUDED.has(t)) };
}

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('service_leases', (t) => {
    t.string('name', 64).primary();
    t.string('holder', 64).nullable();
    t.bigInteger('fencing_token').notNullable().defaultTo(0);
    t.timestamp('expires_at', { useTz: true }).notNullable().defaultTo(knex.raw("'epoch'"));
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex('service_leases').insert({ name: LEASE_NAME });

  const { schema, tables } = await schemaTables(knex);
  await knex.raw(`
    CREATE OR REPLACE FUNCTION "${schema}".enforce_write_fence() RETURNS trigger
    LANGUAGE plpgsql AS $$
    DECLARE
      v_instance text := NULLIF(current_setting('ulexpress.instance_id', true), '');
      v_token    text := NULLIF(current_setting('ulexpress.fencing_token', true), '');
      v_lease    record;
    BEGIN
      IF v_instance IS NULL THEN
        RETURN NULL;
      END IF;
      SELECT holder, fencing_token, expires_at INTO v_lease
        FROM "${schema}".service_leases WHERE name = '${LEASE_NAME}' FOR SHARE;
      IF v_token IS NULL
         OR v_lease.holder IS DISTINCT FROM v_instance
         OR v_lease.fencing_token <> v_token::bigint
         OR v_lease.expires_at <= clock_timestamp() THEN
        RAISE EXCEPTION 'WRITE_FENCED instance=% token=% lease_holder=% lease_token=%',
          v_instance, coalesce(v_token, '-'), coalesce(v_lease.holder, '-'), v_lease.fencing_token
          USING ERRCODE = 'UXF01';
      END IF;
      RETURN NULL;
    END $$;
  `);
  for (const table of tables) {
    await knex.raw(
      `CREATE TRIGGER trg_${table}_write_fence BEFORE INSERT OR UPDATE OR DELETE ON "${schema}"."${table}"
         FOR EACH STATEMENT EXECUTE FUNCTION "${schema}".enforce_write_fence()`,
    );
  }
}

export async function down(knex: Knex): Promise<void> {
  const { schema, tables } = await schemaTables(knex);
  for (const table of tables) {
    await knex.raw(`DROP TRIGGER IF EXISTS trg_${table}_write_fence ON "${schema}"."${table}"`);
  }
  await knex.raw(`DROP FUNCTION IF EXISTS "${schema}".enforce_write_fence()`);
  await knex.schema.dropTableIfExists('service_leases');
}
