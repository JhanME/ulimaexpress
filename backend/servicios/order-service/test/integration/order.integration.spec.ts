import jwt from 'jsonwebtoken';
import request from 'supertest';
import { createLogger, signServiceToken } from '@ulexpress/shared';
import { createOrderApp } from '../../src/app';
import { OrderService } from '../../src/application/services/order.service';
import { loadOrderEnv } from '../../src/config/env';
import { DEFAULT_FEE_POLICY } from '../../src/domain/entities/order.entity';
import { CatalogPort, CatalogProductInfo } from '../../src/domain/ports/repositories';
import { createOrderDb } from '../../src/infrastructure/database/knex';
import {
  FakeDeterministicPaymentGateway,
  signWebhook,
} from '../../src/infrastructure/payment/fake-payment-gateway';
import { DeliveryCodeCipher } from '../../src/infrastructure/security/delivery-code';
import {
  KnexCartRepository,
  KnexDeliveryPointRepository,
  KnexOrderRepository,
} from '../../src/infrastructure/repositories/knex-order.repository';

/**
 * Integración con PostgreSQL real (esquema_pedidos). catalog-service se sustituye por un fake
 * en memoria para aislar las garantías transaccionales de order-service.
 */
describe('order-service PostgreSQL integration', () => {
  const env = loadOrderEnv();
  const db = createOrderDb(env);
  const central = {
    label: 'Cafeteria Central',
    building: 'Edificio F',
    latitude: -12.08473,
    longitude: -76.97141,
  };

  const catalogProducts = new Map<string, CatalogProductInfo>();
  const catalog: CatalogPort = {
    async validateProducts(ids) {
      const products = ids
        .map((id) => catalogProducts.get(id))
        .filter((p): p is CatalogProductInfo => !!p);
      return {
        products,
        missingProductIds: ids.filter((id) => !catalogProducts.has(id)),
        cafeterias: [
          {
            id: 'caf-central',
            name: 'Central',
            status: 'HABILITADA',
            isOpenNow: true,
            location: central,
            managerUserId: 'usr-staff-001',
          },
        ],
      };
    },
    async getCafeteria(id) {
      return id === 'caf-central'
        ? {
            id,
            name: 'Central',
            status: 'HABILITADA',
            isOpenNow: true,
            location: central,
            managerUserId: 'usr-staff-001',
          }
        : null;
    },
  };

  const orderRepo = new KnexOrderRepository(db);
  const service = new OrderService(
    new KnexCartRepository(db),
    orderRepo,
    new KnexDeliveryPointRepository(db),
    catalog,
    new FakeDeterministicPaymentGateway(),
    new DeliveryCodeCipher(env.OTP_ENCRYPTION_KEY),
    DEFAULT_FEE_POLICY,
    { paymentWindowMinutes: 7, webhookSecret: env.PAYMENT_WEBHOOK_SECRET, otpMaxAttempts: 3 },
  );
  const app = createOrderApp({
    jwtSecret: env.JWT_SECRET,
    orders: service,
    logger: createLogger('order-it', 'error'),
  });

  const sign = (sub: string, roles: string[]) =>
    jwt.sign({ roles }, env.JWT_SECRET, { subject: sub, jwtid: `jti-${sub}`, expiresIn: 600 });
  const buyer = sign('usr-buyer-001', ['STUDENT']);
  const otherBuyer = sign('usr-buyer-002', ['STUDENT']);
  const staff = sign('usr-staff-001', ['CAFETERIA_STAFF']);
  const svc = () => signServiceToken(env.JWT_SECRET, 'delivery-service');

  async function deliveryOrder(): Promise<string> {
    await request(app)
      .post('/api/v1/cart/items')
      .set('Authorization', `Bearer ${buyer}`)
      .send({ productId: 'prd-cafe', quantity: 2 })
      .expect(200);
    const res = await request(app)
      .post('/api/v1/orders/checkout')
      .set('Authorization', `Bearer ${buyer}`)
      .send({
        deliveryMode: 'DELIVERY',
        dropoffPointId: 'pt-pabellon-v',
        dropoffReference: 'Aula V-305',
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  function webhook(
    orderId: string,
    transactionId: string,
    amountCents: number,
    status = 'APPROVED',
  ) {
    const body = JSON.stringify({ orderId, transactionId, amountCents, status });
    return request(app)
      .post(`/api/v1/orders/${orderId}/payment-webhook`)
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(body, env.PAYMENT_WEBHOOK_SECRET))
      .send(body);
  }

  beforeAll(async () => {
    await db.migrate.latest();
  });
  beforeEach(async () => {
    await db.raw(`TRUNCATE outbox_events, inbox_events, audit_logs, idempotency_keys, refunds, delivery_codes,
      payments, order_status_history, order_items, orders, cart_items, carts CASCADE`);
    await db.seed.run();
    catalogProducts.clear();
    catalogProducts.set('prd-cafe', {
      id: 'prd-cafe',
      cafeteriaId: 'caf-central',
      name: 'Cafe',
      priceCents: 450,
      availability: 'DISPONIBLE',
      sellable: true,
    });
    catalogProducts.set('prd-triple', {
      id: 'prd-triple',
      cafeteriaId: 'caf-central',
      name: 'Triple',
      priceCents: 850,
      availability: 'DISPONIBLE',
      sellable: true,
    });
    catalogProducts.set('prd-alfajor', {
      id: 'prd-alfajor',
      cafeteriaId: 'caf-norte',
      name: 'Alfajor',
      priceCents: 300,
      availability: 'DISPONIBLE',
      sellable: true,
    });
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('enforces schema isolation: order_svc cannot read esquema_reparto', async () => {
    await expect(db.raw('SELECT * FROM esquema_reparto.deliveries')).rejects.toThrow();
  });

  it('cart accepts a single cafeteria and quotes server-side', async () => {
    await request(app)
      .post('/api/v1/cart/items')
      .set('Authorization', `Bearer ${buyer}`)
      .send({ productId: 'prd-cafe', quantity: 2 })
      .expect(200);
    const other = await request(app)
      .post('/api/v1/cart/items')
      .set('Authorization', `Bearer ${buyer}`)
      .send({ productId: 'prd-alfajor', quantity: 1 });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('CART_DIFFERENT_CAFETERIA');

    const quote = await request(app)
      .get('/api/v1/cart?deliveryMode=DELIVERY&dropoffPointId=pt-pabellon-v')
      .set('Authorization', `Bearer ${buyer}`);
    expect(quote.status).toBe(200);
    expect(quote.body.breakdown).toMatchObject({
      subtotal: { amountCents: 900 },
      deliveryFee: { amountCents: 300 },
      serviceFee: { amountCents: 50 },
      total: { amountCents: 1250 },
    });
  });

  it('checkout freezes prices; a later catalog price change does not alter the order', async () => {
    const orderId = await deliveryOrder();
    catalogProducts.set('prd-cafe', { ...catalogProducts.get('prd-cafe')!, priceCents: 999 });
    const order = await request(app)
      .get(`/api/v1/orders/${orderId}`)
      .set('Authorization', `Bearer ${buyer}`);
    expect(order.body.items[0].unitPrice.amountCents).toBe(450);
    expect(order.body.breakdown.total.amountCents).toBe(1250);
    expect(order.body.status).toBe('PENDIENTE_PAGO');
    expect(order.body.payment.amount.amountCents).toBe(1250);
  });

  it('concurrent checkouts: with the same Idempotency-Key -> one order; without key -> 201 + 409', async () => {
    await request(app)
      .post('/api/v1/cart/items')
      .set('Authorization', `Bearer ${buyer}`)
      .send({ productId: 'prd-cafe', quantity: 1 })
      .expect(200);
    const send = (key?: string) => {
      const r = request(app)
        .post('/api/v1/orders/checkout')
        .set('Authorization', `Bearer ${buyer}`);
      if (key) r.set('Idempotency-Key', key);
      return r.send({ deliveryMode: 'PICK-UP' });
    };
    const same = await Promise.all([
      send('checkout-key-0001'),
      send('checkout-key-0001'),
      send('checkout-key-0001'),
    ]);
    expect(new Set(same.map((r) => r.body.id)).size).toBe(1);
    expect(same.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(await db('orders')).toHaveLength(1);

    await request(app)
      .post('/api/v1/cart/items')
      .set('Authorization', `Bearer ${buyer}`)
      .send({ productId: 'prd-cafe', quantity: 1 })
      .expect(200);
    const noKey = await Promise.all([send(), send()]);
    expect(noKey.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await db('orders')).toHaveLength(2);
  });

  it('payment is idempotent per transactionId: 5 concurrent webhooks -> 1 approved payment, PAGADO once', async () => {
    const orderId = await deliveryOrder();
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(() => webhook(orderId, 'txn-concurrent-0001', 1250)),
    );
    expect(results.every((r) => r.status === 200 && r.body.status === 'PAGADO')).toBe(true);
    expect(await db('payments').where({ order_id: orderId })).toHaveLength(1);
    expect(
      await db('order_status_history').where({ order_id: orderId, to_status: 'PAGADO' }),
    ).toHaveLength(1);
    expect(await db('outbox_events').where({ event_type: 'order.paid' })).toHaveLength(1);
    expect(await db('delivery_codes').where({ order_id: orderId })).toHaveLength(1);

    // Otro transactionId sobre un pedido ya pagado: no se aplica (409) y queda para reembolso
    const second = await webhook(orderId, 'txn-concurrent-0002', 1250);
    expect(second.status).toBe(409);
    expect(
      await db('payments').where({ transaction_id: 'txn-concurrent-0002' }).first(),
    ).toMatchObject({
      status: 'REFUND_REQUIRED',
    });
    expect(await db('outbox_events').where({ event_type: 'order.refund_requested' })).toHaveLength(
      1,
    );
  });

  it('rejects webhooks with invalid signature (401) and wrong amount (422)', async () => {
    const orderId = await deliveryOrder();
    const bad = await request(app)
      .post(`/api/v1/orders/${orderId}/payment-webhook`)
      .set('X-Signature', 'a'.repeat(64))
      .send({ orderId, transactionId: 'txn-bad-sig-01', amountCents: 1250, status: 'APPROVED' });
    expect(bad.status).toBe(401);
    const mismatch = await webhook(orderId, 'txn-mismatch-01', 1);
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.code).toBe('PAYMENT_AMOUNT_MISMATCH');
    const order = await db('orders').where({ id: orderId }).first();
    expect(order.status).toBe('PENDIENTE_PAGO');
  });

  it('payment vs cancellation race: exactly one transition wins', async () => {
    const orderId = await deliveryOrder();
    const [pay, cancel] = await Promise.all([
      request(app)
        .post(`/api/v1/orders/${orderId}/payments`)
        .set('Authorization', `Bearer ${buyer}`)
        .send({ paymentToken: 'tok_visa' }),
      request(app)
        .post(`/api/v1/orders/${orderId}/cancel`)
        .set('Authorization', `Bearer ${buyer}`)
        .send({ reason: 'Me equivoque de pedido' }),
    ]);
    const final = await db('orders').where({ id: orderId }).first();
    const history = await db('order_status_history').where({ order_id: orderId }).orderBy('id');
    expect(history.map((h) => h.to_status)[0]).toBe('PENDIENTE_PAGO');
    if (final.status === 'CANCELADO') {
      // Cancelado primero, o pagado y luego cancelado con reembolso: siempre consistente
      expect(cancel.status).toBe(200);
      const refund = await db('refunds').where({ order_id: orderId }).first();
      const approved = await db('payments').where({ order_id: orderId, status: 'APPROVED' });
      expect(Boolean(refund)).toBe(approved.length === 1);
    } else {
      expect(final.status).toBe('PAGADO');
      expect(pay.status).toBe(200);
    }
    expect(
      await db('payments')
        .where({ order_id: orderId, status: 'APPROVED' })
        .then((r) => r.length),
    ).toBeLessThanOrEqual(1);
  });

  it('real OTP: visible only to the buyer, single-use, locked after max attempts; delivery completes order idempotently', async () => {
    const orderId = await deliveryOrder();
    await request(app)
      .post(`/api/v1/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${buyer}`)
      .send({ paymentToken: 'tok_visa' })
      .expect(200);

    const mine = await request(app)
      .get(`/api/v1/orders/${orderId}`)
      .set('Authorization', `Bearer ${buyer}`);
    expect(mine.body.deliveryCode).toMatch(/^[0-9]{6}$/);
    const code = mine.body.deliveryCode as string;
    const asStaff = await request(app)
      .get(`/api/v1/orders/${orderId}`)
      .set('Authorization', `Bearer ${staff}`);
    expect(asStaff.status).toBe(200);
    expect(asStaff.body.deliveryCode).toBeNull();
    const stranger = await request(app)
      .get(`/api/v1/orders/${orderId}`)
      .set('Authorization', `Bearer ${otherBuyer}`);
    expect(stranger.status).toBe(404);

    const verify = (c: string) =>
      request(app)
        .post(`/internal/v1/orders/${orderId}/delivery-code/verify`)
        .set('Authorization', `Bearer ${svc()}`)
        .send({ code: c });
    // Antes de LISTO_PARA_REPARTO no es entregable
    expect((await verify(code)).body.result).toBe('NOT_DELIVERABLE');

    for (const s of ['EN_PREPARACION', 'LISTO_PARA_REPARTO']) {
      await request(app)
        .patch(`/api/v1/orders/${orderId}/kitchen-status`)
        .set('Authorization', `Bearer ${staff}`)
        .send({ status: s })
        .expect(200);
    }
    const ready = await db('outbox_events').where({ event_type: 'order.ready_for_delivery' });
    expect(ready).toHaveLength(1);
    const readyData = JSON.parse(JSON.stringify(ready[0].payload)).data;
    expect(readyData).toMatchObject({ orderId, compensationCents: 300 });
    expect(JSON.stringify(ready[0].payload)).not.toContain(code); // el OTP nunca viaja en eventos

    const wrong = code === '000000' ? '111111' : '000000';
    expect((await verify(wrong)).body.result).toBe('INVALID');
    expect((await verify(code)).body.result).toBe('VALID');
    expect((await verify(code)).body.result).toBe('ALREADY_USED');
    const after = await request(app)
      .get(`/api/v1/orders/${orderId}`)
      .set('Authorization', `Bearer ${buyer}`);
    expect(after.body.deliveryCode).toBeNull();

    // Un token de usuario no puede usar la ruta interna
    const userCall = await request(app)
      .post(`/internal/v1/orders/${orderId}/delivery-code/verify`)
      .set('Authorization', `Bearer ${buyer}`)
      .send({ code });
    expect(userCall.status).toBe(403);

    // delivery.delivered (consumidor idempotente): solo la primera entrega aplica
    const eventId = '8f1d2c3b-4a5e-4f60-9a7b-1c2d3e4f5a6b';
    expect(
      await service.handleDeliveryDelivered(eventId, {
        orderId,
        deliveredAt: new Date().toISOString(),
      }),
    ).toBe(true);
    expect(await service.handleDeliveryDelivered(eventId, { orderId })).toBe(false);
    expect((await db('orders').where({ id: orderId }).first()).status).toBe('COMPLETADO');
    expect(
      await db('order_status_history').where({ order_id: orderId, to_status: 'COMPLETADO' }),
    ).toHaveLength(1);
  });

  it('locks the OTP after the maximum failed attempts', async () => {
    const orderId = await deliveryOrder();
    await request(app)
      .post(`/api/v1/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${buyer}`)
      .send({ paymentToken: 'tok_visa' })
      .expect(200);
    const code = (
      await request(app).get(`/api/v1/orders/${orderId}`).set('Authorization', `Bearer ${buyer}`)
    ).body.deliveryCode;
    for (const s of ['EN_PREPARACION', 'LISTO_PARA_REPARTO']) {
      await request(app)
        .patch(`/api/v1/orders/${orderId}/kitchen-status`)
        .set('Authorization', `Bearer ${staff}`)
        .send({ status: s })
        .expect(200);
    }
    const wrong = code === '000000' ? '111111' : '000000';
    const verify = (c: string) =>
      request(app)
        .post(`/internal/v1/orders/${orderId}/delivery-code/verify`)
        .set('Authorization', `Bearer ${svc()}`)
        .send({ code: c });
    expect((await verify(wrong)).body.result).toBe('INVALID');
    expect((await verify(wrong)).body.result).toBe('INVALID');
    expect((await verify(wrong)).body.result).toBe('LOCKED');
    expect((await verify(code)).body.result).toBe('LOCKED');
  });

  it('declined payment keeps PENDIENTE_PAGO; expired orders move to EXPIRADO', async () => {
    const orderId = await deliveryOrder();
    const declined = await request(app)
      .post(`/api/v1/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${buyer}`)
      .send({ paymentToken: 'tok_declined' });
    expect(declined.status).toBe(402);
    expect((await db('orders').where({ id: orderId }).first()).status).toBe('PENDIENTE_PAGO');

    expect(await orderRepo.expireOverdue(new Date(Date.now() + 8 * 60_000))).toBe(1);
    expect((await db('orders').where({ id: orderId }).first()).status).toBe('EXPIRADO');
    const pay = await request(app)
      .post(`/api/v1/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${buyer}`)
      .send({ paymentToken: 'tok_visa' });
    expect(pay.status).toBe(409);
  });

  it('PICK-UP flow: LISTO_PARA_RECOJO -> COMPLETADO by buyer confirmation, not repeatable; history paginated', async () => {
    await request(app)
      .post('/api/v1/cart/items')
      .set('Authorization', `Bearer ${buyer}`)
      .send({ productId: 'prd-triple', quantity: 1 })
      .expect(200);
    const created = await request(app)
      .post('/api/v1/orders/checkout')
      .set('Authorization', `Bearer ${buyer}`)
      .send({ deliveryMode: 'PICK-UP' });
    const orderId = created.body.id;
    expect(created.body.breakdown.deliveryFee.amountCents).toBe(0);
    await request(app)
      .post(`/api/v1/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${buyer}`)
      .send({ paymentToken: 'tok_visa' })
      .expect(200);
    const badMode = await request(app)
      .patch(`/api/v1/orders/${orderId}/kitchen-status`)
      .set('Authorization', `Bearer ${staff}`)
      .send({ status: 'LISTO_PARA_REPARTO' });
    expect(badMode.status).toBe(409);
    for (const s of ['EN_PREPARACION', 'LISTO_PARA_RECOJO']) {
      await request(app)
        .patch(`/api/v1/orders/${orderId}/kitchen-status`)
        .set('Authorization', `Bearer ${staff}`)
        .send({ status: s })
        .expect(200);
    }
    await request(app)
      .post(`/api/v1/orders/${orderId}/pickup-confirmation`)
      .set('Authorization', `Bearer ${buyer}`)
      .expect(200);
    const again = await request(app)
      .post(`/api/v1/orders/${orderId}/pickup-confirmation`)
      .set('Authorization', `Bearer ${buyer}`);
    expect(again.status).toBe(409);

    const history = await request(app)
      .get('/api/v1/orders/me/history?pageSize=5')
      .set('Authorization', `Bearer ${buyer}`);
    expect(history.body).toMatchObject({ total: 1, page: 1, pageSize: 5 });
    expect(history.body.items[0].status).toBe('COMPLETADO');
    await expect(db('order_status_history').update({ reason: 'x' })).rejects.toThrow(/append-only/);
  });
});
