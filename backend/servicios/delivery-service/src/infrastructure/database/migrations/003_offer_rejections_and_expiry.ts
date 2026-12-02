import { Knex } from 'knex';

/**
 * Bandeja de ofertas vigente:
 * - Los rechazos son POR REPARTIDOR: la oferta es compartida y sigue PENDING para los demás.
 * - Índice para el listado de vigentes y el barrido de expiración (status, expires_at).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('delivery_offer_rejections', (t) => {
    t.string('offer_id', 64)
      .notNullable()
      .references('id')
      .inTable('delivery_offers')
      .onDelete('CASCADE');
    t.string('courier_id', 64).notNullable().references('id').inTable('couriers');
    t.timestamp('rejected_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.primary(['offer_id', 'courier_id']);
    t.index(['courier_id']);
  });
  await knex.schema.alterTable('delivery_offers', (t) => {
    t.index(['status', 'expires_at'], 'idx_delivery_offers_status_expires');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('delivery_offers', (t) => {
    t.dropIndex(['status', 'expires_at'], 'idx_delivery_offers_status_expires');
  });
  await knex.schema.dropTableIfExists('delivery_offer_rejections');
}
