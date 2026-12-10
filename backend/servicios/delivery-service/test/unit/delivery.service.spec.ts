import jwt from 'jsonwebtoken';
import request from 'supertest';
import { ConflictError, createLogger } from '@ulexpress/shared';
import { createDeliveryApp } from '../../src/app';
import { CourierService } from '../../src/application/services/courier.service';
import { DeliveryService } from '../../src/application/services/delivery.service';
import { OfferService } from '../../src/application/services/offer.service';
import {
  CourierProfile,
  Delivery,
  DeliveryEvent,
  DeliveryOffer,
  GeoPoint,
} from '../../src/domain/entities/delivery.entity';
import {
  CourierRepository,
  DeliveryRepository,
  OfferRepository,
} from '../../src/domain/ports/repositories';
import { DevOtpValidatorAdapter } from '../../src/infrastructure/otp/dev-otp-validator.adapter';

describe('delivery-service HTTP & domain rules', () => {
  const jwtSecret = 'test-secret-key-with-at-least-32-chars';
  const couriersMap = new Map<string, CourierProfile>();
  const locationsMap = new Map<string, GeoPoint>();
  const deliveriesMap = new Map<string, Delivery>();
  const offersMap = new Map<string, DeliveryOffer>();
  const eventsMap = new Map<string, DeliveryEvent[]>();
  const idempotencyStore = new Map<string, Delivery>();

  function signCourierToken(userId = 'usr-courier-001') {
    return jwt.sign({ roles: ['STUDENT', 'COURIER'], fullName: 'Alex Mocaico' }, jwtSecret, {
      subject: userId,
      jwtid: 'jti-1',
      expiresIn: 3600,
    });
  }

  const courierRepo: CourierRepository = {
    async findByUserId(userId) {
      return [...couriersMap.values()].find((c) => c.userId === userId) ?? null;
    },
    async findOrCreateByUserId(userId, fullName) {
      const existing = [...couriersMap.values()].find((c) => c.userId === userId);
      if (existing) return existing;
      const created: CourierProfile = {
        id: `courier-${userId}`,
        userId,
        fullName,
        enabled: true,
        availability: 'NO_DISPONIBLE',
        locationConsent: false,
        activeDeliveryId: null,
        updatedAt: new Date(),
      };
      couriersMap.set(created.id, created);
      return created;
    },
    async updateAvailability(courierId, availability, locationConsent) {
      const c = couriersMap.get(courierId)!;
      c.availability = availability;
      c.locationConsent = locationConsent;
      c.updatedAt = new Date();
      return c;
    },
    async saveLocation(courierId, location) {
      locationsMap.set(courierId, location);
    },
    async getLatestLocation(courierId) {
      return locationsMap.get(courierId) ?? null;
    },
  };

  const offerRepo: OfferRepository = {
    async listForCourier(_courierId, status) {
      return [...offersMap.values()].filter((o) => o.status === status);
    },
    async acceptOfferAtomically({ offerId, courierId, actorUserId, idempotencyKey }) {
      const replayKey = idempotencyKey ? `${actorUserId}:${idempotencyKey}` : null;
      if (replayKey && idempotencyStore.has(replayKey)) {
        return { delivery: idempotencyStore.get(replayKey)!, replayed: true };
      }
      const offer = offersMap.get(offerId);
      if (!offer || offer.status !== 'PENDING') {
        throw new ConflictError(
          'Otro repartidor acepto esta oportunidad primero.',
          'OFFER_ALREADY_ASSIGNED',
        );
      }
      const delivery = deliveriesMap.get(offer.deliveryId)!;
      if (delivery.status !== 'BUSCANDO_REPARTIDOR') {
        throw new ConflictError(
          'Otro repartidor acepto esta oportunidad primero.',
          'OFFER_ALREADY_ASSIGNED',
        );
      }
      offer.status = 'ACCEPTED';
      offer.courierId = courierId;
      delivery.courierId = courierId;
      delivery.status = 'ASIGNADO';
      delivery.assignedAt = new Date();
      delivery.updatedAt = new Date();
      const c = couriersMap.get(courierId)!;
      c.availability = 'OCUPADO';
      c.activeDeliveryId = delivery.id;
      eventsMap.get(delivery.id)!.push({
        status: 'ASIGNADO',
        occurredAt: new Date(),
        label: 'Repartidor asignado',
        actorId: c.userId,
      });
      if (replayKey) idempotencyStore.set(replayKey, { ...delivery });
      return { delivery, replayed: false };
    },
    async rejectOffer(offerId) {
      const offer = offersMap.get(offerId);
      if (offer) offer.status = 'REJECTED';
    },
    async expireOverdue() {
      return { expired: [], roundsOpened: [], exhausted: [] };
    },
  };

  const deliveryRepo: DeliveryRepository = {
    async findById(id) {
      return deliveriesMap.get(id) ?? null;
    },
    async listEvents(id) {
      return eventsMap.get(id) ?? [];
    },
    async transitionStatus({ deliveryId, toStatus, eventLabel, actorUserId }) {
      const d = deliveriesMap.get(deliveryId)!;
      d.status = toStatus;
      d.updatedAt = new Date();
      eventsMap.get(deliveryId)!.push({
        status: toStatus,
        occurredAt: new Date(),
        label: eventLabel,
        actorId: actorUserId,
      });
      return d;
    },
    async incrementOtpAttempts(id) {
      const d = deliveriesMap.get(id)!;
      d.otpFailedAttempts += 1;
      return d.otpFailedAttempts;
    },
    async confirmDelivered({ deliveryId, courierId, actorUserId }) {
      const d = deliveriesMap.get(deliveryId)!;
      d.status = 'ENTREGADO';
      d.updatedAt = new Date();
      const c = couriersMap.get(courierId)!;
      c.availability = 'NO_DISPONIBLE';
      c.locationConsent = false;
      c.activeDeliveryId = null;
      eventsMap.get(deliveryId)!.push({
        status: 'ENTREGADO',
        occurredAt: new Date(),
        label: 'Entrega confirmada',
        actorId: actorUserId,
      });
      return d;
    },
    async abandonBeforePickup({ deliveryId, courierId, actorUserId }) {
      const d = deliveriesMap.get(deliveryId)!;
      d.status = 'BUSCANDO_REPARTIDOR';
      d.courierId = null;
      d.assignedAt = null;
      const c = couriersMap.get(courierId)!;
      c.availability = 'NO_DISPONIBLE';
      c.activeDeliveryId = null;
      eventsMap.get(deliveryId)!.push({
        status: 'BUSCANDO_REPARTIDOR',
        occurredAt: new Date(),
        label: 'Entrega liberada antes del recojo',
        actorId: actorUserId,
      });
    },
    async suspendForIncident({ deliveryId }) {
      const d = deliveriesMap.get(deliveryId)!;
      d.status = 'EN_INCIDENCIA';
      return {
        incidentId: 'incident-1',
        deliveryId,
        deliveryStatus: 'EN_INCIDENCIA',
        createdAt: new Date(),
      };
    },
  };

  const app = createDeliveryApp({
    jwtSecret,
    courierService: new CourierService(courierRepo),
    offerService: new OfferService(courierRepo, offerRepo),
    deliveryService: new DeliveryService(
      deliveryRepo,
      courierRepo,
      new DevOtpValidatorAdapter('482913'),
      5,
    ),
    logger: createLogger('delivery-service-test', 'error'),
  });

  beforeEach(() => {
    couriersMap.clear();
    locationsMap.clear();
    deliveriesMap.clear();
    offersMap.clear();
    eventsMap.clear();
    idempotencyStore.clear();

    const place = {
      label: 'Cafeteria',
      building: 'Edificio F',
      latitude: -12.08,
      longitude: -76.97,
    };
    deliveriesMap.set('delivery-001', {
      id: 'delivery-001',
      orderId: 'order-2026-001',
      buyerId: 'usr-buyer-001',
      courierId: null,
      status: 'BUSCANDO_REPARTIDOR',
      pickup: place,
      dropoff: place,
      assignedAt: null,
      estimatedArrivalAt: null,
      otpFailedAttempts: 0,
      updatedAt: new Date(),
    });
    offersMap.set('offer-001', {
      id: 'offer-001',
      deliveryId: 'delivery-001',
      orderId: 'order-2026-001',
      courierId: null,
      pickup: place,
      dropoff: place,
      distanceMeters: 620,
      estimatedMinutes: 9,
      compensationCents: 350,
      currency: 'PEN',
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 300000),
      roundNumber: 1,
      radiusMeters: null,
    });
    eventsMap.set('delivery-001', []);
  });

  it('requires location consent when setting DISPONIBLE and blocks location without consent', async () => {
    const token = signCourierToken();

    const badAvail = await request(app)
      .patch('/api/couriers/me/availability')
      .set('Authorization', `Bearer ${token}`)
      .send({ availability: 'DISPONIBLE', locationConsent: false });
    expect(badAvail.status).toBe(400);

    const noConsentLoc = await request(app)
      .put('/api/couriers/me/location')
      .set('Authorization', `Bearer ${token}`)
      .send({ latitude: -12.08, longitude: -76.97, capturedAt: new Date().toISOString() });
    expect(noConsentLoc.status).toBe(403);

    const okAvail = await request(app)
      .patch('/api/v1/couriers/me/availability')
      .set('Authorization', `Bearer ${token}`)
      .send({ availability: 'DISPONIBLE', locationConsent: true });
    expect(okAvail.status).toBe(200);
    expect(okAvail.body.availability).toBe('DISPONIBLE');

    const okLoc = await request(app)
      .put('/api/v1/couriers/me/location')
      .set('Authorization', `Bearer ${token}`)
      .send({ latitude: -12.08, longitude: -76.97, capturedAt: new Date().toISOString() });
    expect(okLoc.status).toBe(204);
  });

  it('executes full delivery lifecycle, OTP validation, and hides location after ENTREGADO', async () => {
    const token = signCourierToken();
    await request(app)
      .patch('/api/couriers/me/availability')
      .set('Authorization', `Bearer ${token}`)
      .send({ availability: 'DISPONIBLE', locationConsent: true });

    await request(app)
      .put('/api/couriers/me/location')
      .set('Authorization', `Bearer ${token}`)
      .send({ latitude: -12.08, longitude: -76.97, capturedAt: new Date().toISOString() });

    const accept = await request(app)
      .post('/api/delivery-offers/offer-001/accept')
      .set('Authorization', `Bearer ${token}`);
    expect(accept.status).toBe(200);
    expect(accept.body.status).toBe('ASIGNADO');

    // Second accept returns 409
    const secondAccept = await request(app)
      .post('/api/delivery-offers/offer-001/accept')
      .set('Authorization', `Bearer ${signCourierToken('usr-courier-002')}`);
    expect(secondAccept.status).toBe(409);

    const pickup = await request(app)
      .patch('/api/deliveries/delivery-001/pickup')
      .set('Authorization', `Bearer ${token}`);
    expect(pickup.status).toBe(200);
    expect(pickup.body.status).toBe('RECOGIDO');

    // Abandonment after pickup is forbidden (409)
    const abandon = await request(app)
      .post('/api/deliveries/delivery-001/abandonment')
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'EMERGENCY' });
    expect(abandon.status).toBe(409);

    const start = await request(app)
      .patch('/api/deliveries/delivery-001/start')
      .set('Authorization', `Bearer ${token}`);
    expect(start.status).toBe(200);
    expect(start.body.status).toBe('EN_CAMINO');

    // Tracking includes location while active
    const activeTracking = await request(app)
      .get('/api/deliveries/delivery-001/tracking')
      .set('Authorization', `Bearer ${token}`);
    expect(activeTracking.status).toBe(200);
    expect(activeTracking.body.courierLocation).not.toBeNull();

    // Invalid OTP returns 400
    const badOtp = await request(app)
      .post('/api/deliveries/delivery-001/confirmation')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: '000000' });
    expect(badOtp.status).toBe(400);
    expect(badOtp.body.code).toBe('INVALID_OTP');

    // Valid OTP completes delivery
    const confirm = await request(app)
      .post('/api/deliveries/delivery-001/confirmation')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: '482913' });
    expect(confirm.status).toBe(200);
    expect(confirm.body.status).toBe('ENTREGADO');

    // Tracking hides location after ENTREGADO
    const finalTracking = await request(app)
      .get('/api/deliveries/delivery-001/tracking')
      .set('Authorization', `Bearer ${token}`);
    expect(finalTracking.status).toBe(200);
    expect(finalTracking.body.courierLocation).toBeNull();
  });

  it('ESC-REP-TRAZ-01: tracking incluye actorLabel sin exponer IDs ni datos personales', async () => {
    const token = signCourierToken();
    await request(app)
      .patch('/api/couriers/me/availability')
      .set('Authorization', `Bearer ${token}`)
      .send({ availability: 'DISPONIBLE', locationConsent: true });
    // Historial previo: un evento sin actor (anterior al cambio), uno automático y uno de un actor
    // que no es repartidor (no verificable).
    eventsMap.get('delivery-001')!.push(
      { status: 'BUSCANDO_REPARTIDOR', occurredAt: new Date('2026-12-01T10:00:00Z'), label: 'Buscando repartidor', actorId: null },
      { status: 'BUSCANDO_REPARTIDOR', occurredAt: new Date('2026-12-01T10:00:01Z'), label: 'Buscando repartidor', actorId: 'svc:order-service' },
      { status: 'BUSCANDO_REPARTIDOR', occurredAt: new Date('2026-12-01T10:00:02Z'), label: 'Nota', actorId: 'usr-no-courier' },
    );
    expect((await request(app).post('/api/delivery-offers/offer-001/accept').set('Authorization', `Bearer ${token}`)).status).toBe(200);
    expect((await request(app).patch('/api/deliveries/delivery-001/pickup').set('Authorization', `Bearer ${token}`)).status).toBe(200);
    const before = (await request(app).get('/api/deliveries/delivery-001/tracking').set('Authorization', `Bearer ${token}`)).body;

    const start = await request(app).patch('/api/deliveries/delivery-001/start').set('Authorization', `Bearer ${token}`);
    expect(start.status).toBe(200);

    const asCourier = await request(app).get('/api/deliveries/delivery-001/tracking').set('Authorization', `Bearer ${token}`);
    expect(asCourier.status).toBe(200);
    const events = asCourier.body.events as Array<Record<string, unknown>>;
    // Se conservan los eventos anteriores y se agrega exactamente uno EN_CAMINO.
    expect(events.slice(0, before.events.length).map(({ actorLabel: _a, ...e }) => e)).toEqual(
      before.events.map(({ actorLabel: _a, ...e }: Record<string, unknown>) => e),
    );
    expect(events.length).toBe(before.events.length + 1);
    expect(events.filter((e) => e.status === 'EN_CAMINO')).toHaveLength(1);
    const last = events[events.length - 1]!;
    expect(last).toMatchObject({ status: 'EN_CAMINO', label: 'Pedido en camino', actorLabel: 'Tú (repartidor)' });
    expect(String(last.occurredAt)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(events.slice(0, 3).map((e) => e.actorLabel)).toEqual([null, 'Sistema', null]);

    const buyerToken = jwt.sign({ roles: ['STUDENT'], fullName: 'Carlos' }, jwtSecret, {
      subject: 'usr-buyer-001',
      jwtid: 'jti-buyer',
      expiresIn: 3600,
    });
    const asBuyer = await request(app).get('/api/deliveries/delivery-001/tracking').set('Authorization', `Bearer ${buyerToken}`);
    expect(asBuyer.status).toBe(200);
    expect(asBuyer.body.events[asBuyer.body.events.length - 1].actorLabel).toBe('Repartidor asignado');
    const raw = JSON.stringify(asBuyer.body.events);
    for (const secret of ['usr-courier-001', 'usr-no-courier', 'svc:', '@']) expect(raw).not.toContain(secret);
  });

  it('replays the previous result when the same Idempotency-Key is retried', async () => {
    const token = signCourierToken();
    await request(app)
      .patch('/api/v1/couriers/me/availability')
      .set('Authorization', `Bearer ${token}`)
      .send({ availability: 'DISPONIBLE', locationConsent: true });

    const first = await request(app)
      .post('/api/v1/delivery-offers/offer-001/accept')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'accept-offer-001-try');
    expect(first.status).toBe(200);
    expect(first.headers['idempotent-replayed']).toBe('false');

    const retry = await request(app)
      .post('/api/v1/delivery-offers/offer-001/accept')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'accept-offer-001-try');
    expect(retry.status).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body).toEqual(first.body);

    // Sin clave, un reintento ya no es idempotente: la oferta está tomada
    const noKey = await request(app)
      .post('/api/v1/delivery-offers/offer-001/accept')
      .set('Authorization', `Bearer ${token}`);
    expect(noKey.status).toBe(409);
  });

  it('rejects a malformed Idempotency-Key with 400', async () => {
    const res = await request(app)
      .post('/api/v1/delivery-offers/offer-001/accept')
      .set('Authorization', `Bearer ${signCourierToken()}`)
      .set('Idempotency-Key', 'bad key!');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });
});
