import { Knex } from 'knex';

/**
 * RF4.3 / RF4.4 / RF4.10: búsqueda por rondas.
 * - `round_number`: ronda de la oferta (las existentes quedan como ronda 1).
 * - `radius_meters`: radio con el que empezó la ronda (null en ofertas anteriores = sin límite).
 * - Índice único (delivery_id, round_number): un reproceso del vencimiento no puede crear dos veces
 *   la misma ronda siguiente.
 * Sin tablas nuevas: el trigger de fencing de 004 sigue cubriendo delivery_offers.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('delivery_offers', (t) => {
    t.integer('round_number').notNullable().defaultTo(1);
    t.integer('radius_meters').nullable();
  });
  // Ofertas previas: si una entrega tuviera varias (no debería), se numeran por fecha de creación.
  await knex.raw(`
    UPDATE delivery_offers o SET round_number = r.n
    FROM (SELECT id, row_number() OVER (PARTITION BY delivery_id ORDER BY created_at, id) AS n
          FROM delivery_offers) r
    WHERE r.id = o.id AND r.n <> 1`);
  await knex.schema.alterTable('delivery_offers', (t) => {
    t.unique(['delivery_id', 'round_number'], { indexName: 'uq_delivery_offers_round' });
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('delivery_offers', (t) => {
    t.dropUnique(['delivery_id', 'round_number'], 'uq_delivery_offers_round');
    t.dropColumn('radius_meters');
    t.dropColumn('round_number');
  });
}
