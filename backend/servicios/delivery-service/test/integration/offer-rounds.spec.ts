import { loadDeliveryEnv } from '../../src/config/env';
import { SearchPolicy } from '../../src/domain/search-policy';
import { createDeliveryDb } from '../../src/infrastructure/database/knex';
import {
  KnexCourierRepository,
  KnexDeliveryRequestRepository,
  KnexOfferRepository,
} from '../../src/infrastructure/repositories/knex-delivery.repository';

/**
 * RF4.3 / RF4.4 / RF4.10: rondas de búsqueda contra PostgreSQL real (base de pruebas, TRUNCATE).
 * El vencimiento se fuerza pasando `now` al barrido real (expireOverdue), sin tocar los datos.
 */
describe('búsqueda por rondas (RF4.3, RF4.4, RF4.10)', () => {
  const env = loadDeliveryEnv();
  const db = createDeliveryDb(env);
  const policy: SearchPolicy = {
    maxRounds: 2,
    initialRadiusMeters: 500,
    radiusStepMeters: 500,
    maxRadiusMeters: 800, // la ronda 2 queda topada en 800 m, no 1000 m
    offerTtlMinutes: 30,
    locationMaxAgeSeconds: 900,
  };
  const offers = new KnexOfferRepository(db, undefined, policy);
  const requests = new KnexDeliveryRequestRepository(db);
  const couriers = new KnexCourierRepository(db);
  const pickup = { label: 'Cafeteria Central', building: 'Edificio F', latitude: -12.08473, longitude: -76.97141 };
  const dropoff = { label: 'Pabellon V', building: 'Pabellon V', latitude: -12.08591, longitude: -76.97059 };
  // ~0,0063° de latitud ≈ 700 m al norte del recojo: fuera de la ronda 1 (500 m), dentro de la 2.
  const far = { latitude: pickup.latitude + 0.0063, longitude: pickup.longitude };
  let seq = 0;

  async function newDelivery() {
    seq += 1;
    const r = await requests.createFromOrderEvent(
      `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      { orderId: `ord-it-${seq}`, buyerId: 'usr-buyer-001', pickup, dropoff, distanceMeters: 180, estimatedMinutes: 6, compensationCents: 350 },
      policy,
    );
    expect(r.created).toBe(true);
    return { deliveryId: r.deliveryId!, offerId: r.offerId! };
  }

  async function courierAt(userId: string, at: { latitude: number; longitude: number }) {
    const c = await couriers.findOrCreateByUserId(userId, userId);
    await couriers.updateAvailability(c.id, 'DISPONIBLE', true);
    await couriers.saveLocation(c.id, { ...at, capturedAt: new Date().toISOString() });
    return c;
  }

  const offerRows = (deliveryId: string) =>
    db('delivery_offers').where({ delivery_id: deliveryId }).orderBy('round_number');
  const afterExpiry = async (offerId: string) => {
    const row = await db('delivery_offers').where({ id: offerId }).first();
    return new Date(new Date(row.expires_at).getTime() + 1000);
  };

  beforeAll(async () => {
    await db.migrate.latest();
  });
  beforeEach(async () => {
    await db.raw(`TRUNCATE outbox_events, inbox_events, audit_logs, idempotency_keys, delivery_incidents,
      delivery_offer_rejections, delivery_events, delivery_offers, deliveries, courier_locations, couriers CASCADE`);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('vencimiento de la última oferta vigente abre UNA sola ronda nueva (mismo pedido, radio ampliado)', async () => {
    const { deliveryId, offerId } = await newDelivery();
    const lejos = await courierAt('usr-it-far', far);
    // Ronda 1 (500 m): el repartidor a ~700 m no es elegible.
    expect((await offers.listForCourier(lejos.id, 'PENDING')).map((o) => o.id)).toEqual([]);

    const now = await afterExpiry(offerId);
    // Dos barridos simultáneos y un reproceso: una sola ronda 2.
    const [a, b] = await Promise.all([offers.expireOverdue(now), offers.expireOverdue(now)]);
    const again = await offers.expireOverdue(now);
    expect(a.roundsOpened.length + b.roundsOpened.length + again.roundsOpened.length).toBe(1);

    const rows = await offerRows(deliveryId);
    expect(rows.map((r) => [r.round_number, r.status, r.radius_meters])).toEqual([
      [1, 'EXPIRED', 500],
      [2, 'PENDING', 800],
    ]);
    expect(rows[1].order_id).toBe(rows[0].order_id);
    expect(rows[1].id).not.toBe(offerId);
    expect(new Date(rows[1].expires_at).getTime()).toBe(now.getTime() + 30 * 60_000);
    expect((await db('deliveries').where({ id: deliveryId }).first()).status).toBe('BUSCANDO_REPARTIDOR');

    // Ronda 2 (800 m): ahora sí la ve, con roundNumber y el mismo pedido/entrega.
    const inbox = await offers.listForCourier(lejos.id, 'PENDING');
    expect(inbox.map((o) => [o.deliveryId, o.orderId, o.roundNumber])).toEqual([[deliveryId, rows[0].order_id, 2]]);
  });

  it('aceptación confirmada antes del vencimiento conserva la asignación y no abre otra ronda', async () => {
    const { deliveryId, offerId } = await newDelivery();
    const cerca = await courierAt('usr-it-near', pickup);
    await offers.acceptOfferAtomically({ offerId, courierId: cerca.id, actorUserId: 'usr-it-near' });

    const r = await offers.expireOverdue(await afterExpiry(offerId));
    expect(r).toEqual({ expired: [], roundsOpened: [], exhausted: [] });
    expect((await offerRows(deliveryId)).map((o) => [o.round_number, o.status])).toEqual([[1, 'ACCEPTED']]);
    const d = await db('deliveries').where({ id: deliveryId }).first();
    expect([d.status, d.courier_id]).toEqual(['ASIGNADO', cerca.id]);
  });

  it('carrera aceptación vs. vencimiento: o queda asignada o se abre la ronda 2, nunca ambas', async () => {
    const { deliveryId, offerId } = await newDelivery();
    const cerca = await courierAt('usr-it-race', pickup);
    const now = await afterExpiry(offerId);
    await Promise.allSettled([
      offers.acceptOfferAtomically({ offerId, courierId: cerca.id, actorUserId: 'usr-it-race' }),
      offers.expireOverdue(now),
    ]);
    const d = await db('deliveries').where({ id: deliveryId }).first();
    const rows = await offerRows(deliveryId);
    if (d.status === 'ASIGNADO') expect(rows).toHaveLength(1);
    else expect(rows.map((o) => o.round_number)).toEqual([1, 2]);
  });

  it('agotar las rondas deja la entrega en SIN_REPARTIDOR una sola vez y avisa a Pedidos', async () => {
    const { deliveryId, offerId } = await newDelivery();
    await offers.expireOverdue(await afterExpiry(offerId));
    const round2 = (await offerRows(deliveryId))[1];
    const now = await afterExpiry(round2.id);
    const [a, b] = await Promise.all([offers.expireOverdue(now), offers.expireOverdue(now)]);
    await offers.expireOverdue(new Date(now.getTime() + 60_000));
    expect(a.exhausted.length + b.exhausted.length).toBe(1);

    expect((await db('deliveries').where({ id: deliveryId }).first()).status).toBe('SIN_REPARTIDOR');
    // Historial de las rondas conservado.
    expect((await offerRows(deliveryId)).map((o) => [o.round_number, o.status])).toEqual([
      [1, 'EXPIRED'],
      [2, 'EXPIRED'],
    ]);
    const events = await db('delivery_events').where({ delivery_id: deliveryId }).orderBy('id');
    expect(events.map((e) => e.status)).toEqual(['BUSCANDO_REPARTIDOR', 'BUSCANDO_REPARTIDOR', 'SIN_REPARTIDOR']);
    const outbox = await db('outbox_events').where({ event_type: 'delivery.sin_repartidor' });
    expect(outbox).toHaveLength(1);
    const data = (typeof outbox[0].payload === 'string' ? JSON.parse(outbox[0].payload) : outbox[0].payload).data;
    expect(data).toMatchObject({ deliveryId, rounds: 2, lastRadiusMeters: 800 });
  });
});
