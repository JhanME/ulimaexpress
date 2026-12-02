import { Knex } from 'knex';
import { APPEND_ONLY_FUNCTION_SQL, appendOnlyTriggerSql } from '@ulexpress/shared';

/**
 * Auditoría append-only en user-service: PostgreSQL rechaza UPDATE/DELETE sobre audit_logs.
 * Además, una sola solicitud PENDING de rol COURIER por usuario.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(APPEND_ONLY_FUNCTION_SQL);
  await knex.raw(appendOnlyTriggerSql('audit_logs'));

  // Cerrar duplicados previos antes del índice único (conserva la más antigua).
  await knex.raw(`
    UPDATE courier_role_requests r SET status = 'SUPERSEDED', resolved_at = now()
    WHERE status = 'PENDING' AND EXISTS (
      SELECT 1 FROM courier_role_requests o
      WHERE o.user_id = r.user_id AND o.status = 'PENDING' AND o.created_at < r.created_at
    );
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX uq_courier_role_requests_pending
    ON courier_role_requests (user_id) WHERE status = 'PENDING';
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP INDEX IF EXISTS uq_courier_role_requests_pending');
  await knex.raw('DROP TRIGGER IF EXISTS trg_audit_logs_append_only ON audit_logs');
  await knex.raw('DROP FUNCTION IF EXISTS forbid_audit_mutation()');
}
