import jwt from 'jsonwebtoken';
import request from 'supertest';
import { createLogger } from '@ulexpress/shared';
import { createDeliveryApp } from '../../src/app';
import { CourierService } from '../../src/application/services/courier.service';
import { DeliveryService } from '../../src/application/services/delivery.service';
import { OfferService } from '../../src/application/services/offer.service';
import { loadDeliveryEnv } from '../../src/config/env';
import { DEFAULT_SEARCH_POLICY } from '../../src/domain/search-policy';
import { createDeliveryDb } from '../../src/infrastructure/database/knex';
import { DevOtpValidatorAdapter } from '../../src/infrastructure/otp/dev-otp-validator.adapter';
import {
  KnexCourierRepository,
  KnexCourierRoleSyncRepository,
  KnexDeliveryRepository,
  KnexDeliveryRequestRepository,
  KnexOfferRepository,
} from '../../src/infrastructure/repositories/knex-delivery.repository';

/**
 * ADR de aceptación exclusiva de una oferta — prueba contra PostgreSQL real.
 * Nota: usa el esquema esquema_reparto del entorno de desarrollo y lo reinicia (TRUNCATE).
 */
describe('delivery-service PostgreSQL integration & concurrency (ADR aceptación exclusiva)', () => {
  const env = loadDeliveryEnv();
  const db = createDeliveryDb(env);

  const app = createDeliveryApp({
    jwtSecret: env.JWT_SECRET,
    courierService: new CourierService(new KnexCourierRepository(db)),
    offerService: new OfferService(new KnexCourierRepository(db), new KnexOfferRepository(db)),
    deliveryService: new DeliveryService(
      new KnexDeliveryRepository(db),
      new KnexCourierRepository(db),
      new DevOtpValidatorAdapter(env.DEV_STATIC_OTP ?? '482913'),
      env.OTP_MAX_ATTEMPTS,
    ),
    logger: createLogger('delivery-integration-test', 'error'),
  });

  function signCourier(userId: string, fullName: string) {
    return jwt.sign({ roles: ['STUDENT', 'COURIER'], fullName }, env.JWT_SECRET, {
      subject: userId,
      jwtid: `jti-${userId}`,
      expiresIn: 3600,
    });
  }

  const token1 = signCourier('usr-courier-001', 'Alex Mocaico');
  const token2 = signCourier('usr-courier-002', 'Lucia Torres');

  async function makeBothAvailable() {
    for (const token of [token1, token2]) {
      const res = await request(app)
        .patch('/api/v1/couriers/me/availability')
        .set('Authorization', `Bearer ${token}`)
        .send({ availability: 'DISPONIBLE', locationConsent: true });
      expect(res.status).toBe(200);
      // RF4.3: solo es elegible con ubicación vigente (en el punto de recojo de offer-001).
      const loc = await request(app)
        .put('/api/v1/couriers/me/location')
        .set('Authorization', `Bearer ${token}`)
        .send({ latitude: -12.08473, longitude: -76.97141, capturedAt: new Date().toISOString() });
      expect(loc.status).toBeLessThan(300);
    }
  }

  beforeAll(async () => {
    await db.migrate.latest();
  });

  beforeEach(async () => {
    // TRUNCATE no dispara el trigger row-level append-only; solo se usa para reiniciar pruebas.
    await db.raw(`TRUNCATE outbox_events, inbox_events, audit_logs, idempotency_keys, delivery_incidents,
      delivery_offer_rejections,
      delivery_events, delivery_offers, deliveries, courier_locations, couriers CASCADE`);
    await db.seed.run();
  });

  afterAll(async () => {
    await db.destroy();
  });

  it('enforces schema isolation: delivery_svc cannot query esquema_usuarios.users', async () => {
    await expect(db.raw('SELECT * FROM esquema_usuarios.users')).rejects.toThrow();
  });

  it('two concurrent accepts: exactly one 200 and one 409 OFFER_ALREADY_ASSIGNED, invariants hold', async () => {
    await makeBothAvailable();

    const [res1, res2] = await Promise.all([
      request(app)
        .post('/api/v1/delivery-offers/offer-001/accept')
        .set('Authorization', `Bearer ${token1}`)
        .set('Idempotency-Key', 'it-accept-courier-001'),
      request(app)
        .post('/api/v1/delivery-offers/offer-001/accept')
        .set('Authorization', `Bearer ${token2}`)
        .set('Idempotency-Key', 'it-accept-courier-002'),
    ]);

    expect([res1.status, res2.status].sort()).toEqual([200, 409]);
    const loser = res1.status === 409 ? res1 : res2;
    expect(loser.body.code).toBe('OFFER_ALREADY_ASSIGNED');

    // Una sola asignación activa para la entrega
    const active = await db('deliveries')
      .where({ id: 'delivery-001' })
      .whereIn('status', ['ASIGNADO', 'RECOGIDO', 'EN_CAMINO', 'EN_INCIDENCIA']);
    expect(active).toHaveLength(1);
    expect(active[0].courier_id).toBeTruthy();

    // Un solo repartidor OCUPADO, y es el asignado
    const busy = await db('couriers').where({ availability: 'OCUPADO' });
    expect(busy).toHaveLength(1);
    expect(busy[0].id).toBe(active[0].courier_id);
    expect(busy[0].active_delivery_id).toBe('delivery-001');

    // Un solo evento outbox delivery.assigned
    const outbox = await db('outbox_events').where({ event_type: 'delivery.assigned' });
    expect(outbox).toHaveLength(1);

    // Auditoría: una asignación y un intento rechazado
    const audit = await db('audit_logs').orderBy('id');
    expect(audit.filter((a) => a.action === 'DELIVERY_ASSIGNED')).toHaveLength(1);
    expect(audit.filter((a) => a.action === 'DELIVERY_OFFER_ACCEPT_REJECTED')).toHaveLength(1);
  });

  it('audit_logs is append-only: UPDATE and DELETE are rejected by PostgreSQL', async () => {
    await makeBothAvailable();
    await request(app)
      .post('/api/v1/delivery-offers/offer-001/accept')
      .set('Authorization', `Bearer ${token1}`);

    await expect(db('audit_logs').update({ action: 'TAMPERED' })).rejects.toThrow(/append-only/);
    await expect(db('audit_logs').del()).rejects.toThrow(/append-only/);
    const rows = await db('audit_logs').where({ action: 'DELIVERY_ASSIGNED' });
    expect(rows).toHaveLength(1);
  });

  it('retry with the same Idempotency-Key returns the previous result without side effects', async () => {
    await makeBothAvailable();
    const key = 'it-retry-same-key-001';

    const first = await request(app)
      .post('/api/v1/delivery-offers/offer-001/accept')
      .set('Authorization', `Bearer ${token1}`)
      .set('Idempotency-Key', key);
    expect(first.status).toBe(200);
    expect(first.headers['idempotent-replayed']).toBe('false');

    // Reintentos concurrentes con la misma clave (p. ej. timeout de red en Flutter)
    const retries = await Promise.all(
      [1, 2, 3].map(() =>
        request(app)
          .post('/api/v1/delivery-offers/offer-001/accept')
          .set('Authorization', `Bearer ${token1}`)
          .set('Idempotency-Key', key),
      ),
    );
    for (const r of retries) {
      expect(r.status).toBe(200);
      expect(r.headers['idempotent-replayed']).toBe('true');
      expect(r.body).toEqual(first.body);
    }

    expect(await db('outbox_events').where({ event_type: 'delivery.assigned' })).toHaveLength(1);
    expect(await db('delivery_events').where({ status: 'ASIGNADO' })).toHaveLength(1);
    expect(await db('idempotency_keys')).toHaveLength(1);

    // La misma clave para otra oferta se rechaza (422)
    await db('deliveries').insert({
      id: 'delivery-002',
      order_id: 'order-2026-002',
      buyer_id: 'usr-buyer-001',
      status: 'BUSCANDO_REPARTIDOR',
      pickup: JSON.stringify({ label: 'A', building: 'A', latitude: 0, longitude: 0 }),
      dropoff: JSON.stringify({ label: 'B', building: 'B', latitude: 0, longitude: 0 }),
    });
    await db('delivery_offers').insert({
      id: 'offer-002',
      delivery_id: 'delivery-002',
      order_id: 'order-2026-002',
      pickup: JSON.stringify({ label: 'A', building: 'A', latitude: 0, longitude: 0 }),
      dropoff: JSON.stringify({ label: 'B', building: 'B', latitude: 0, longitude: 0 }),
      distance_meters: 100,
      estimated_minutes: 3,
      compensation_cents: 300,
      expires_at: new Date(Date.now() + 600000),
    });
    const reused = await request(app)
      .post('/api/v1/delivery-offers/offer-002/accept')
      .set('Authorization', `Bearer ${token1}`)
      .set('Idempotency-Key', key);
    expect(reused.status).toBe(422);
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('rejects accept when the courier is not DISPONIBLE (409 COURIER_NOT_AVAILABLE)', async () => {
    const res = await request(app)
      .post('/api/v1/delivery-offers/offer-001/accept')
      .set('Authorization', `Bearer ${token1}`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('COURIER_NOT_AVAILABLE');
  });

  it('order.ready_for_delivery consumer creates one delivery + offer per event (idempotent)', async () => {
    const repo = new KnexDeliveryRequestRepository(db);
    const place = { label: 'A', building: 'A', latitude: -12.08, longitude: -76.97 };
    const req = {
      orderId: 'ord-it-001',
      buyerId: 'usr-buyer-001',
      pickup: place,
      dropoff: place,
      distanceMeters: 180,
      estimatedMinutes: 6,
      compensationCents: 300,
    };
    const eventId = '0b6c2a1e-1111-4a2b-8c3d-9e8f7a6b5c4d';
    const first = await repo.createFromOrderEvent(eventId, req, DEFAULT_SEARCH_POLICY);
    expect(first.created).toBe(true);
    expect((await repo.createFromOrderEvent(eventId, req, DEFAULT_SEARCH_POLICY)).created).toBe(false);
    // Otro evento para el mismo pedido no duplica la entrega
    const other = await repo.createFromOrderEvent('0b6c2a1e-2222-4a2b-8c3d-9e8f7a6b5c4d', req, DEFAULT_SEARCH_POLICY);
    expect(other).toMatchObject({ created: false, deliveryId: first.deliveryId });
    expect(await db('deliveries').where({ order_id: 'ord-it-001' })).toHaveLength(1);
    const offer = await db('delivery_offers').where({ order_id: 'ord-it-001' }).first();
    expect(offer).toMatchObject({ status: 'PENDING', compensation_cents: 300 });
  });

  describe('bandeja de ofertas (GET /delivery-offers)', () => {
    const place = { label: 'P', building: 'B', latitude: -12.08, longitude: -76.97 };

    /** Crea una entrega BUSCANDO_REPARTIDOR + oferta con el estado y vencimiento indicados. */
    async function makeOffer(id: string, opts: { status?: string; expiresInMs: number }) {
      await db('deliveries').insert({
        id: `delivery-${id}`,
        order_id: `order-${id}`,
        buyer_id: 'usr-buyer-001',
        status: 'BUSCANDO_REPARTIDOR',
        pickup: JSON.stringify(place),
        dropoff: JSON.stringify(place),
      });
      await db('delivery_offers').insert({
        id,
        delivery_id: `delivery-${id}`,
        order_id: `order-${id}`,
        pickup: JSON.stringify(place),
        dropoff: JSON.stringify(place),
        distance_meters: 200,
        estimated_minutes: 5,
        compensation_cents: 300,
        status: opts.status ?? 'PENDING',
        expires_at: new Date(Date.now() + opts.expiresInMs),
      });
    }
    const list = (token: string, query = '') =>
      request(app).get(`/api/v1/delivery-offers${query}`).set('Authorization', `Bearer ${token}`);
    const ids = (res: request.Response) => res.body.items.map((o: { id: string }) => o.id).sort();

    it('sin parámetro devuelve solo PENDING vigentes (ni vencidas, ni expiradas, ni invalidadas)', async () => {
      await makeOffer('offer-vigente', { expiresInMs: 60_000 });
      await makeOffer('offer-vencida', { expiresInMs: -1_000 }); // PENDING pero vencida
      await makeOffer('offer-expirada', { status: 'EXPIRED', expiresInMs: -60_000 });
      await makeOffer('offer-invalidada', { status: 'INVALIDATED', expiresInMs: 60_000 });
      await makeBothAvailable(); // RF4.3: la bandeja vigente es solo para repartidores elegibles

      const res = await list(token1);
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual(['offer-001', 'offer-vigente']);
      expect(res.body.items.every((o: { status: string }) => o.status === 'PENDING')).toBe(true);
      expect(ids(await list(token1, '?status=PENDING'))).toEqual(ids(res));

      // Con filtro explícito se respeta: la vencida aparece como EXPIRED
      const expired = await list(token1, '?status=EXPIRED');
      expect(ids(expired)).toEqual(['offer-expirada', 'offer-vencida']);
      expect(expired.body.items.every((o: { status: string }) => o.status === 'EXPIRED')).toBe(
        true,
      );
      expect((await list(token1, '?status=NO_EXISTE')).status).toBe(400);
    });

    it('las aceptadas no reaparecen como disponibles; el ganador las ve en ACCEPTED', async () => {
      await makeBothAvailable();
      const acc = await request(app)
        .post('/api/v1/delivery-offers/offer-001/accept')
        .set('Authorization', `Bearer ${token1}`);
      expect(acc.status).toBe(200);
      expect(ids(await list(token1))).toEqual([]);
      expect(ids(await list(token2))).toEqual([]);
      expect(ids(await list(token1, '?status=ACCEPTED'))).toEqual(['offer-001']);
      expect(ids(await list(token2, '?status=ACCEPTED'))).toEqual([]); // no ve la de otro
      // Reintento idempotente tras aceptar: misma respuesta, sin segunda asignación
      const key = 'it-retry-after-list-0001';
      await makeOffer('offer-retry', { expiresInMs: 60_000 });
      await request(app)
        .patch('/api/v1/couriers/me/availability')
        .set('Authorization', `Bearer ${token2}`)
        .send({ availability: 'DISPONIBLE', locationConsent: true });
      const first = await request(app)
        .post('/api/v1/delivery-offers/offer-retry/accept')
        .set('Authorization', `Bearer ${token2}`)
        .set('Idempotency-Key', key);
      const again = await request(app)
        .post('/api/v1/delivery-offers/offer-retry/accept')
        .set('Authorization', `Bearer ${token2}`)
        .set('Idempotency-Key', key);
      expect(first.status).toBe(200);
      expect(again.status).toBe(200);
      expect(again.headers['idempotent-replayed']).toBe('true');
      expect(again.body).toEqual(first.body);
    });

    it('vencidas: el barrido las marca EXPIRED con auditoría y accept responde 409 OFFER_EXPIRED', async () => {
      await makeBothAvailable();
      await makeOffer('offer-por-vencer', { expiresInMs: -500 });
      const late = await request(app)
        .post('/api/v1/delivery-offers/offer-por-vencer/accept')
        .set('Authorization', `Bearer ${token1}`);
      expect(late.status).toBe(409);
      expect(late.body.code).toBe('OFFER_EXPIRED');

      const repo = new KnexOfferRepository(db);
      const sweep = await repo.expireOverdue(new Date());
      expect(sweep.expired).toEqual(['offer-por-vencer']);
      // RF4.3: era la última oferta vigente de la entrega -> se abre la ronda 2 (una sola vez).
      expect(sweep.roundsOpened.map((r) => [r.deliveryId, r.roundNumber])).toEqual([
        ['delivery-offer-por-vencer', 2],
      ]);
      expect(await repo.expireOverdue(new Date())).toEqual({ expired: [], roundsOpened: [], exhausted: [] }); // idempotente
      expect((await db('delivery_offers').where({ id: 'offer-por-vencer' }).first()).status).toBe(
        'EXPIRED',
      );
      expect(
        await db('audit_logs').where({
          action: 'DELIVERY_OFFER_EXPIRED',
          entity_id: 'offer-por-vencer',
        }),
      ).toHaveLength(1);
      const again = await request(app)
        .post('/api/v1/delivery-offers/offer-por-vencer/accept')
        .set('Authorization', `Bearer ${token2}`);
      expect(again.body.code).toBe('OFFER_EXPIRED');
      expect(await db('couriers').where({ availability: 'OCUPADO' })).toHaveLength(0);
      // offer-001 (vigente) no se expira
      expect((await db('delivery_offers').where({ id: 'offer-001' }).first()).status).toBe(
        'PENDING',
      );
    });

    it('el rechazo es por repartidor: sigue disponible para el otro y no reaparece para quien rechazó', async () => {
      await makeBothAvailable();
      const rej = await request(app)
        .post('/api/v1/delivery-offers/offer-001/reject')
        .set('Authorization', `Bearer ${token1}`);
      expect(rej.status).toBe(204);
      const rejAgain = await request(app)
        .post('/api/v1/delivery-offers/offer-001/reject')
        .set('Authorization', `Bearer ${token1}`);
      expect(rejAgain.status).toBe(204); // idempotente

      expect(ids(await list(token1))).toEqual([]);
      expect(ids(await list(token2))).toEqual(['offer-001']);
      const mine = await list(token1, '?status=REJECTED');
      expect(ids(mine)).toEqual(['offer-001']);
      expect(mine.body.items[0].status).toBe('REJECTED');

      const blocked = await request(app)
        .post('/api/v1/delivery-offers/offer-001/accept')
        .set('Authorization', `Bearer ${token1}`);
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('OFFER_REJECTED_BY_COURIER');
      const ok = await request(app)
        .post('/api/v1/delivery-offers/offer-001/accept')
        .set('Authorization', `Bearer ${token2}`);
      expect(ok.status).toBe(200);
      expect(await db('delivery_offer_rejections')).toHaveLength(1);
      expect(await db('audit_logs').where({ action: 'DELIVERY_OFFER_REJECTED' })).toHaveLength(1);
    });
  });

  it('user.courier_role_updated (COURIER retirado) deshabilita al repartidor aunque su JWT siga vigente', async () => {
    await makeBothAvailable();
    const sync = new KnexCourierRoleSyncRepository(db);
    const eventId = '5d0f3c2a-7b1e-4c8d-9a6f-2e3b4c5d6e7f';
    expect(await sync.applyCourierRoleUpdate(eventId, 'usr-courier-001', false)).toBe(true);
    expect(await sync.applyCourierRoleUpdate(eventId, 'usr-courier-001', false)).toBe(false);
    const c = await db('couriers').where({ user_id: 'usr-courier-001' }).first();
    expect(c).toMatchObject({ enabled: false, availability: 'NO_DISPONIBLE' });

    const list = await request(app)
      .get('/api/v1/delivery-offers')
      .set('Authorization', `Bearer ${token1}`);
    expect(list.status).toBe(403);
    const acc = await request(app)
      .post('/api/v1/delivery-offers/offer-001/accept')
      .set('Authorization', `Bearer ${token1}`);
    expect(acc.status).toBe(403);
    expect(await db('audit_logs').where({ action: 'COURIER_DISABLED' })).toHaveLength(1);
  });
});
