import { Knex } from 'knex';
import { APPEND_ONLY_FUNCTION_SQL, appendOnlyTriggerSql } from '@ulexpress/shared';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('cafeterias', (t) => {
    t.string('id', 64).primary();
    t.string('name', 150).notNullable();
    t.jsonb('location').notNullable();
    t.string('building', 80).notNullable().index();
    t.string('opens_at', 5).notNullable();
    t.string('closes_at', 5).notNullable();
    t.string('status', 20).notNullable().defaultTo('HABILITADA');
    t.string('manager_user_id', 64).nullable().index();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex.raw(
    `ALTER TABLE cafeterias ADD CONSTRAINT ck_cafeterias_status CHECK (status IN ('HABILITADA','DESHABILITADA'))`,
  );

  await knex.schema.createTable('categories', (t) => {
    t.string('id', 64).primary();
    t.string('cafeteria_id', 64)
      .notNullable()
      .references('id')
      .inTable('cafeterias')
      .onDelete('CASCADE');
    t.string('name', 80).notNullable();
    t.integer('sort_order').notNullable().defaultTo(0);
    t.boolean('active').notNullable().defaultTo(true);
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(['cafeteria_id', 'name']);
  });

  await knex.schema.createTable('products', (t) => {
    t.string('id', 64).primary();
    t.string('cafeteria_id', 64)
      .notNullable()
      .references('id')
      .inTable('cafeterias')
      .onDelete('CASCADE');
    t.string('category_id', 64).notNullable().references('id').inTable('categories');
    t.string('name', 150).notNullable();
    t.text('description').notNullable().defaultTo('');
    t.text('image_url').nullable();
    t.integer('price_cents').notNullable();
    t.string('availability', 20).notNullable().defaultTo('DISPONIBLE');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['cafeteria_id', 'category_id']);
  });
  await knex.raw(`ALTER TABLE products ADD CONSTRAINT ck_products_price CHECK (price_cents > 0)`);
  await knex.raw(
    `ALTER TABLE products ADD CONSTRAINT ck_products_availability CHECK (availability IN ('DISPONIBLE','NO_DISPONIBLE'))`,
  );

  // RF2.5: precio actualizado con registro de fecha (historial inmutable)
  await knex.schema.createTable('product_price_history', (t) => {
    t.bigIncrements('id').primary();
    t.string('product_id', 64)
      .notNullable()
      .references('id')
      .inTable('products')
      .onDelete('CASCADE');
    t.integer('old_price_cents').notNullable();
    t.integer('new_price_cents').notNullable();
    t.string('changed_by', 64).notNullable();
    t.timestamp('changed_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['product_id', 'changed_at']);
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
  await knex.raw(appendOnlyTriggerSql('product_price_history'));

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
  await knex.schema.dropTableIfExists('audit_logs');
  await knex.schema.dropTableIfExists('product_price_history');
  await knex.raw('DROP FUNCTION IF EXISTS forbid_audit_mutation() CASCADE');
  await knex.schema.dropTableIfExists('products');
  await knex.schema.dropTableIfExists('categories');
  await knex.schema.dropTableIfExists('cafeterias');
}
