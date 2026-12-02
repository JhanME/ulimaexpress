import jwt from 'jsonwebtoken';
import request from 'supertest';
import { createLogger, signServiceToken } from '@ulexpress/shared';
import { createCatalogApp } from '../../src/app';
import { CatalogService } from '../../src/application/services/catalog.service';
import { loadCatalogEnv } from '../../src/config/env';
import { createCatalogDb } from '../../src/infrastructure/database/knex';
import {
  KnexCafeteriaRepository,
  KnexCategoryRepository,
  KnexProductRepository,
} from '../../src/infrastructure/repositories/knex-catalog.repository';

/** Integración con PostgreSQL real (esquema_catalogo). Reinicia el esquema con TRUNCATE. */
describe('catalog-service PostgreSQL integration', () => {
  const env = loadCatalogEnv();
  const db = createCatalogDb(env);
  const app = createCatalogApp({
    jwtSecret: env.JWT_SECRET,
    catalog: new CatalogService(
      new KnexCafeteriaRepository(db),
      new KnexCategoryRepository(db),
      new KnexProductRepository(db),
      { getUser: async (id) => ({ id, roles: ['CAFETERIA_STAFF'], status: 'ACTIVO' }) },
    ),
    logger: createLogger('catalog-it', 'error'),
  });

  const sign = (sub: string, roles: string[]) =>
    jwt.sign({ roles }, env.JWT_SECRET, { subject: sub, jwtid: `jti-${sub}`, expiresIn: 600 });
  const staff = sign('usr-staff-001', ['CAFETERIA_STAFF']);
  const otherStaff = sign('usr-staff-999', ['CAFETERIA_STAFF']);
  const student = sign('usr-buyer-001', ['STUDENT']);

  beforeAll(async () => {
    await db.migrate.latest();
  });
  beforeEach(async () => {
    await db.raw(
      'TRUNCATE outbox_events, audit_logs, product_price_history, products, categories, cafeterias CASCADE',
    );
    await db.seed.run();
  });
  afterAll(async () => {
    // Deja el esquema compartido en el estado sembrado (las demos en vivo usan la misma BD).
    await db.raw(
      'TRUNCATE outbox_events, audit_logs, product_price_history, products, categories, cafeterias CASCADE',
    );
    await db.seed.run();
    await db.destroy();
  });

  it('enforces schema isolation: catalog_svc cannot read esquema_pedidos', async () => {
    await expect(db.raw('SELECT * FROM esquema_pedidos.orders')).rejects.toThrow();
  });

  it('students list enabled cafeterias and the catalog grouped by category', async () => {
    const list = await request(app)
      .get('/api/v1/cafeterias')
      .set('Authorization', `Bearer ${student}`);
    expect(list.status).toBe(200);
    expect(list.body.items.map((c: { id: string }) => c.id).sort()).toEqual([
      'caf-central',
      'caf-norte',
    ]);

    const catalog = await request(app)
      .get('/api/v1/cafeterias/caf-central/products')
      .set('Authorization', `Bearer ${student}`);
    expect(catalog.status).toBe(200);
    expect(catalog.body.categories.map((c: { name: string }) => c.name)).toEqual([
      'Bebidas',
      'Sandwiches',
    ]);
    const cafe = catalog.body.categories[0].products.find(
      (p: { id: string }) => p.id === 'prd-cafe-americano',
    );
    expect(cafe.price).toEqual({ amount: 4.5, amountCents: 450, currency: 'PEN' });
  });

  it('price update is transactional: product, history, append-only audit and one outbox event', async () => {
    const res = await request(app)
      .patch('/api/v1/products/prd-cafe-americano/price')
      .set('Authorization', `Bearer ${staff}`)
      .send({ priceCents: 500 });
    expect(res.status).toBe(200);
    expect(res.body.price.amountCents).toBe(500);

    const history = await db('product_price_history').where({ product_id: 'prd-cafe-americano' });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      old_price_cents: 450,
      new_price_cents: 500,
      changed_by: 'usr-staff-001',
    });
    expect(
      await db('outbox_events').where({ event_type: 'catalog.product_price_changed' }),
    ).toHaveLength(1);
    await expect(db('product_price_history').update({ new_price_cents: 1 })).rejects.toThrow(
      /append-only/,
    );
    await expect(db('audit_logs').del()).rejects.toThrow(/append-only/);
  });

  it('a manager of another cafeteria cannot change prices (403) and nothing is written', async () => {
    const res = await request(app)
      .patch('/api/v1/products/prd-cafe-americano/price')
      .set('Authorization', `Bearer ${otherStaff}`)
      .send({ priceCents: 100 });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NOT_CAFETERIA_MANAGER');
    expect(await db('product_price_history')).toHaveLength(0);
  });

  it('rejects non-integer prices (cents only)', async () => {
    const res = await request(app)
      .patch('/api/v1/products/prd-cafe-americano/price')
      .set('Authorization', `Bearer ${staff}`)
      .send({ priceCents: 4.5 });
    expect(res.status).toBe(400);
  });

  it('availability toggle hides product from sale in validate-batch (internal, SERVICE only)', async () => {
    const off = await request(app)
      .patch('/api/v1/products/prd-triple/availability')
      .set('Authorization', `Bearer ${staff}`)
      .send({ availability: 'NO_DISPONIBLE' });
    expect(off.status).toBe(200);

    const forbidden = await request(app)
      .post('/internal/v1/products/validate-batch')
      .set('Authorization', `Bearer ${student}`)
      .send({ productIds: ['prd-triple'] });
    expect(forbidden.status).toBe(403);

    const svc = signServiceToken(env.JWT_SECRET, 'order-service');
    const res = await request(app)
      .post('/internal/v1/products/validate-batch')
      .set('Authorization', `Bearer ${svc}`)
      .send({ productIds: ['prd-triple', 'prd-cafe-americano', 'prd-missing'] });
    expect(res.status).toBe(200);
    expect(res.body.missingProductIds).toEqual(['prd-missing']);
    const byId = Object.fromEntries(
      res.body.products.map((p: { id: string; sellable: boolean }) => [p.id, p.sellable]),
    );
    expect(byId).toEqual({ 'prd-triple': false, 'prd-cafe-americano': true });
  });
});
