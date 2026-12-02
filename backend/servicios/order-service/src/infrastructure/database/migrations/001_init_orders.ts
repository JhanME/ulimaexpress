import { Knex } from 'knex';
import { APPEND_ONLY_FUNCTION_SQL, appendOnlyTriggerSql } from '@ulexpress/shared';

export async function up(knex: Knex): Promise<void> {
  // Puntos de entrega autorizados del campus (RF3.2)
  await knex.schema.createTable('delivery_points', (t) => {
    t.string('id', 64).primary();
    t.string('label', 120).notNullable();
    t.string('building', 80).notNullable();
    t.decimal('latitude', 10, 7).notNullable();
    t.decimal('longitude', 10, 7).notNullable();
    t.boolean('active').notNullable().defaultTo(true);
  });

  // Un carrito por usuario, de una sola cafetería (RF3.1)
  await knex.schema.createTable('carts', (t) => {
    t.string('user_id', 64).primary();
    t.string('cafeteria_id', 64).nullable();
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex.schema.createTable('cart_items', (t) => {
    t.string('id', 64).primary();
    t.string('user_id', 64)
      .notNullable()
      .references('user_id')
      .inTable('carts')
      .onDelete('CASCADE');
    t.string('product_id', 64).notNullable();
    t.integer('quantity').notNullable();
    t.string('notes', 200).nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(['user_id', 'product_id']);
  });
  await knex.raw(
    'ALTER TABLE cart_items ADD CONSTRAINT ck_cart_items_qty CHECK (quantity BETWEEN 1 AND 20)',
  );

  await knex.schema.createTable('orders', (t) => {
    t.string('id', 64).primary();
    t.string('buyer_id', 64).notNullable();
    t.string('cafeteria_id', 64).notNullable();
    t.string('status', 32).notNullable();
    t.string('delivery_mode', 16).notNullable();
    t.jsonb('pickup').notNullable();
    t.jsonb('dropoff').nullable();
    t.integer('distance_meters').nullable();
    t.integer('subtotal_cents').notNullable();
    t.integer('delivery_fee_cents').notNullable();
    t.integer('service_fee_cents').notNullable();
    t.integer('total_cents').notNullable();
    t.string('currency', 3).notNullable().defaultTo('PEN');
    t.timestamp('expires_at', { useTz: true }).notNullable();
    t.timestamp('paid_at', { useTz: true }).nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['buyer_id', 'created_at']);
    t.index(['cafeteria_id', 'status']);
    t.index(['status', 'expires_at']);
  });
  await knex.raw(`ALTER TABLE orders ADD CONSTRAINT ck_orders_status CHECK (status IN
    ('PENDIENTE_PAGO','PAGADO','EN_PREPARACION','LISTO_PARA_RECOJO','LISTO_PARA_REPARTO','COMPLETADO','EXPIRADO','CANCELADO'))`);
  await knex.raw(
    `ALTER TABLE orders ADD CONSTRAINT ck_orders_mode CHECK (delivery_mode IN ('PICK-UP','DELIVERY'))`,
  );
  await knex.raw(`ALTER TABLE orders ADD CONSTRAINT ck_orders_total CHECK
    (total_cents = subtotal_cents + delivery_fee_cents + service_fee_cents AND subtotal_cents > 0)`);

  // Ítems con precio congelado: un cambio de catálogo no altera pedidos confirmados
  await knex.schema.createTable('order_items', (t) => {
    t.bigIncrements('id').primary();
    t.string('order_id', 64).notNullable().references('id').inTable('orders').onDelete('CASCADE');
    t.string('product_id', 64).notNullable();
    t.string('name', 150).notNullable();
    t.integer('unit_price_cents').notNullable();
    t.integer('quantity').notNullable();
    t.string('notes', 200).nullable();
    t.integer('line_total_cents').notNullable();
  });

  await knex.schema.createTable('order_status_history', (t) => {
    t.bigIncrements('id').primary();
    t.string('order_id', 64).notNullable().references('id').inTable('orders').onDelete('CASCADE');
    t.string('from_status', 32).nullable();
    t.string('to_status', 32).notNullable();
    t.string('actor_id', 64).nullable();
    t.string('reason', 300).nullable();
    t.timestamp('occurred_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['order_id', 'occurred_at']);
  });

  // RF3.5: un mismo transactionId no puede confirmar el pago más de una vez
  await knex.schema.createTable('payments', (t) => {
    t.string('id', 64).primary();
    t.string('order_id', 64).notNullable().references('id').inTable('orders');
    t.string('provider', 40).notNullable();
    t.string('transaction_id', 128).notNullable().unique();
    t.integer('amount_cents').notNullable();
    t.string('status', 32).notNullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  // Como máximo un pago aprobado por pedido
  await knex.raw(
    `CREATE UNIQUE INDEX uq_payments_approved_order ON payments (order_id) WHERE status = 'APPROVED'`,
  );

  // RF3.6: OTP de entrega (hash + cifrado), uso único y límite de intentos
  await knex.schema.createTable('delivery_codes', (t) => {
    t.string('order_id', 64).primary().references('id').inTable('orders').onDelete('CASCADE');
    t.string('code_hash', 64).notNullable();
    t.string('salt', 32).notNullable();
    t.text('code_ciphertext').notNullable();
    t.integer('failed_attempts').notNullable().defaultTo(0);
    t.timestamp('used_at', { useTz: true }).nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  // RF3.9: el reembolso tiene estado independiente del pedido
  await knex.schema.createTable('refunds', (t) => {
    t.string('id', 64).primary();
    t.string('order_id', 64).notNullable().unique().references('id').inTable('orders');
    t.integer('amount_cents').notNullable();
    t.string('status', 20).notNullable().defaultTo('SOLICITADO');
    t.string('reason', 300).notNullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('idempotency_keys', (t) => {
    t.string('user_id', 64).notNullable();
    t.string('scope', 64).notNullable();
    t.string('idempotency_key', 128).notNullable();
    t.string('resource_id', 64).notNullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.primary(['user_id', 'scope', 'idempotency_key']);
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
  await knex.raw(APPEND_ONLY_FUNCTION_SQL);
  await knex.raw(appendOnlyTriggerSql('audit_logs'));
  await knex.raw(appendOnlyTriggerSql('order_status_history'));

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
  for (const table of [
    'outbox_events',
    'inbox_events',
    'audit_logs',
    'idempotency_keys',
    'refunds',
    'delivery_codes',
    'payments',
    'order_status_history',
    'order_items',
    'orders',
    'cart_items',
    'carts',
    'delivery_points',
  ]) {
    await knex.schema.dropTableIfExists(table);
  }
  await knex.raw('DROP FUNCTION IF EXISTS forbid_audit_mutation() CASCADE');
}
