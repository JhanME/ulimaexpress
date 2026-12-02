import { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('couriers', (t) => {
    t.string('id', 64).primary();
    t.string('user_id', 64).notNullable().unique();
    t.string('full_name', 150).notNullable();
    t.boolean('enabled').notNullable().defaultTo(true);
    t.string('availability', 20).notNullable().defaultTo('NO_DISPONIBLE');
    t.boolean('location_consent').notNullable().defaultTo(false);
    t.string('active_delivery_id', 64).nullable();
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('courier_locations', (t) => {
    t.string('courier_id', 64).primary().references('id').inTable('couriers').onDelete('CASCADE');
    t.decimal('latitude', 10, 7).notNullable();
    t.decimal('longitude', 10, 7).notNullable();
    t.decimal('accuracy_meters', 8, 2).nullable();
    t.timestamp('captured_at', { useTz: true }).notNullable();
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('deliveries', (t) => {
    t.string('id', 64).primary();
    t.string('order_id', 64).notNullable();
    t.string('buyer_id', 64).notNullable();
    t.string('courier_id', 64).nullable().references('id').inTable('couriers');
    t.string('status', 32).notNullable().defaultTo('BUSCANDO_REPARTIDOR');
    t.jsonb('pickup').notNullable();
    t.jsonb('dropoff').notNullable();
    t.timestamp('assigned_at', { useTz: true }).nullable();
    t.timestamp('estimated_arrival_at', { useTz: true }).nullable();
    t.integer('otp_failed_attempts').notNullable().defaultTo(0);
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  // Garantías transaccionales en PostgreSQL (ADR-CON-03 / ESC-17):
  // 1) Un pedido tiene como máximo una entrega activa
  // 2) Un repartidor tiene como máximo una entrega activa
  await knex.raw(`
    CREATE UNIQUE INDEX uq_deliveries_active_order
    ON deliveries (order_id)
    WHERE status IN ('ASIGNADO', 'RECOGIDO', 'EN_CAMINO', 'EN_INCIDENCIA');
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX uq_deliveries_active_courier
    ON deliveries (courier_id)
    WHERE courier_id IS NOT NULL AND status IN ('ASIGNADO', 'RECOGIDO', 'EN_CAMINO', 'EN_INCIDENCIA');
  `);

  await knex.schema.createTable('delivery_offers', (t) => {
    t.string('id', 64).primary();
    t.string('delivery_id', 64)
      .notNullable()
      .references('id')
      .inTable('deliveries')
      .onDelete('CASCADE');
    t.string('order_id', 64).notNullable();
    t.string('courier_id', 64).nullable().references('id').inTable('couriers');
    t.jsonb('pickup').notNullable();
    t.jsonb('dropoff').notNullable();
    t.integer('distance_meters').notNullable();
    t.integer('estimated_minutes').notNullable();
    t.integer('compensation_cents').notNullable();
    t.string('currency', 3).notNullable().defaultTo('PEN');
    t.string('status', 20).notNullable().defaultTo('PENDING');
    t.timestamp('expires_at', { useTz: true }).notNullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['delivery_id', 'status']);
  });

  await knex.schema.createTable('delivery_events', (t) => {
    t.bigIncrements('id').primary();
    t.string('delivery_id', 64)
      .notNullable()
      .references('id')
      .inTable('deliveries')
      .onDelete('CASCADE');
    t.string('status', 32).notNullable();
    t.string('label', 150).notNullable();
    t.string('actor_id', 64).nullable();
    t.timestamp('occurred_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['delivery_id', 'occurred_at']);
  });

  await knex.schema.createTable('delivery_incidents', (t) => {
    t.string('id', 64).primary();
    t.string('delivery_id', 64)
      .notNullable()
      .references('id')
      .inTable('deliveries')
      .onDelete('CASCADE');
    t.string('courier_id', 64).notNullable();
    t.string('type', 40).notNullable();
    t.text('description').notNullable();
    t.jsonb('evidence_urls').notNullable().defaultTo('[]');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('audit_logs', (t) => {
    t.bigIncrements('id').primary();
    t.string('actor_id', 64).nullable();
    t.string('entity_type', 40).notNullable();
    t.string('entity_id', 64).notNullable();
    t.string('action', 64).notNullable();
    t.jsonb('metadata').nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('inbox_events', (t) => {
    t.uuid('event_id').primary();
    t.string('event_type', 100).notNullable();
    t.timestamp('processed_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('outbox_events', (t) => {
    t.uuid('id').primary();
    t.string('event_type', 100).notNullable();
    t.integer('event_version').notNullable().defaultTo(1);
    t.string('correlation_id', 64).notNullable();
    t.string('producer', 64).notNullable();
    t.jsonb('payload').notNullable();
    t.string('status', 20).notNullable().defaultTo('PENDING');
    t.integer('attempts').notNullable().defaultTo(0);
    t.text('last_error').nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('published_at', { useTz: true }).nullable();
    t.index(['status', 'created_at']);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('outbox_events');
  await knex.schema.dropTableIfExists('inbox_events');
  await knex.schema.dropTableIfExists('audit_logs');
  await knex.schema.dropTableIfExists('delivery_incidents');
  await knex.schema.dropTableIfExists('delivery_events');
  await knex.schema.dropTableIfExists('delivery_offers');
  await knex.schema.dropTableIfExists('deliveries');
  await knex.schema.dropTableIfExists('courier_locations');
  await knex.schema.dropTableIfExists('couriers');
}
