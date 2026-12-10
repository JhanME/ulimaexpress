import crypto from 'crypto';
import { Knex } from 'knex';
import { ConflictError, insertOutboxEvent, NotFoundError } from '@ulexpress/shared';
import {
  Cart,
  canTransition,
  DeliveryMode,
  DeliveryPoint,
  KitchenStatus,
  Order,
  OrderStatus,
  Place,
  RefundStatus,
} from '../../domain/entities/order.entity';
import {
  CartRepository,
  ConfirmPaymentOutcome,
  DeliveryPointRepository,
  NewOrder,
  OrderRepository,
} from '../../domain/ports/repositories';

const PRODUCER = 'order-service';
const CHECKOUT_SCOPE = 'order.checkout';
type Row = Record<string, unknown>;

function toDate(val: unknown): Date {
  return val instanceof Date ? val : new Date(String(val));
}
function parseJson<T>(val: unknown): T {
  return (typeof val === 'string' ? JSON.parse(val) : val) as T;
}

function mapOrder(row: Row, items: Row[]): Order {
  return {
    id: String(row.id),
    buyerId: String(row.buyer_id),
    cafeteriaId: String(row.cafeteria_id),
    status: row.status as OrderStatus,
    deliveryMode: row.delivery_mode as DeliveryMode,
    pickup: parseJson<Place>(row.pickup),
    dropoff: row.dropoff ? parseJson<Order['dropoff']>(row.dropoff) : null,
    distanceMeters: row.distance_meters === null ? null : Number(row.distance_meters),
    items: items.map((i) => ({
      productId: String(i.product_id),
      name: String(i.name),
      unitPriceCents: Number(i.unit_price_cents),
      quantity: Number(i.quantity),
      notes: i.notes ? String(i.notes) : null,
      lineTotalCents: Number(i.line_total_cents),
    })),
    breakdown: {
      subtotalCents: Number(row.subtotal_cents),
      deliveryFeeCents: Number(row.delivery_fee_cents),
      serviceFeeCents: Number(row.service_fee_cents),
      totalCents: Number(row.total_cents),
    },
    expiresAt: toDate(row.expires_at),
    paidAt: row.paid_at ? toDate(row.paid_at) : null,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

async function loadOrder(db: Knex | Knex.Transaction, orderId: string): Promise<Order | null> {
  const row = await db('orders').where({ id: orderId }).first();
  if (!row) return null;
  const items = await db('order_items').where({ order_id: orderId }).orderBy('id');
  return mapOrder(row, items);
}

async function lockOrder(trx: Knex.Transaction, orderId: string): Promise<Row> {
  const row = await trx('orders').where({ id: orderId }).forUpdate().first();
  if (!row) throw new NotFoundError('No se encontro el pedido.', 'ORDER_NOT_FOUND');
  return row;
}

/** Cambia el estado con historial, auditoría y evento outbox, dentro de la transacción. */
async function changeStatus(
  trx: Knex.Transaction,
  row: Row,
  to: OrderStatus,
  actorId: string | null,
  extra: { reason?: string; changes?: Row; eventData?: Record<string, unknown> } = {},
): Promise<void> {
  const from = row.status as OrderStatus;
  if (!canTransition(from, to)) {
    throw new ConflictError(`No se puede pasar de ${from} a ${to}.`, 'INVALID_ORDER_TRANSITION');
  }
  const now = new Date();
  await trx('orders')
    .where({ id: row.id, status: from })
    .update({ status: to, updated_at: now, ...(extra.changes ?? {}) });
  await trx('order_status_history').insert({
    order_id: row.id,
    from_status: from,
    to_status: to,
    actor_id: actorId,
    reason: extra.reason ?? null,
    occurred_at: now,
  });
  await trx('audit_logs').insert({
    actor_id: actorId,
    entity_type: 'ORDER',
    entity_id: row.id,
    action: `ORDER_${to}`,
    metadata: JSON.stringify({ from, reason: extra.reason }),
  });
  await insertOutboxEvent(trx, {
    eventType: 'order.status_changed',
    producer: PRODUCER,
    payload: {
      orderId: String(row.id),
      buyerId: String(row.buyer_id),
      cafeteriaId: String(row.cafeteria_id),
      fromStatus: from,
      toStatus: to,
      occurredAt: now.toISOString(),
      ...(extra.eventData ?? {}),
    },
  });
}

export class KnexDeliveryPointRepository implements DeliveryPointRepository {
  constructor(private readonly db: Knex) {}

  private map(r: Row): DeliveryPoint {
    return {
      id: String(r.id),
      label: String(r.label),
      building: String(r.building),
      latitude: Number(r.latitude),
      longitude: Number(r.longitude),
      active: Boolean(r.active),
    };
  }

  async list(): Promise<DeliveryPoint[]> {
    return (await this.db('delivery_points').where({ active: true }).orderBy('label')).map((r) =>
      this.map(r),
    );
  }

  async findById(id: string): Promise<DeliveryPoint | null> {
    const r = await this.db('delivery_points').where({ id }).first();
    return r ? this.map(r) : null;
  }
}

export class KnexCartRepository implements CartRepository {
  constructor(private readonly db: Knex) {}

  async get(userId: string): Promise<Cart> {
    const cart = await this.db('carts').where({ user_id: userId }).first();
    const items = await this.db('cart_items').where({ user_id: userId }).orderBy('created_at');
    return {
      userId,
      cafeteriaId: cart?.cafeteria_id ?? null,
      items: items.map((i) => ({
        id: String(i.id),
        productId: String(i.product_id),
        quantity: Number(i.quantity),
        notes: i.notes ? String(i.notes) : null,
      })),
    };
  }

  async upsertItem(p: {
    userId: string;
    cafeteriaId: string;
    productId: string;
    quantity: number;
    notes: string | null;
  }): Promise<Cart> {
    await this.db.transaction(async (trx) => {
      await trx('carts')
        .insert({ user_id: p.userId, cafeteria_id: p.cafeteriaId, updated_at: new Date() })
        .onConflict('user_id')
        .ignore();
      const cart = await trx('carts').where({ user_id: p.userId }).forUpdate().first();
      const count = await trx('cart_items')
        .where({ user_id: p.userId })
        .count<{ c: string }[]>('* as c');
      const empty = Number(count[0]?.c ?? 0) === 0;
      // Regla RF3.1 re-verificada bajo bloqueo: una sola cafetería por carrito.
      if (!empty && cart.cafeteria_id && cart.cafeteria_id !== p.cafeteriaId) {
        throw new ConflictError(
          'El carrito solo puede contener productos de una misma cafeteria.',
          'CART_DIFFERENT_CAFETERIA',
        );
      }
      await trx('carts')
        .where({ user_id: p.userId })
        .update({ cafeteria_id: p.cafeteriaId, updated_at: new Date() });
      await trx('cart_items')
        .insert({
          id: `ci-${crypto.randomUUID()}`,
          user_id: p.userId,
          product_id: p.productId,
          quantity: p.quantity,
          notes: p.notes,
        })
        .onConflict(['user_id', 'product_id'])
        .merge({ quantity: p.quantity, notes: p.notes });
    });
    return this.get(p.userId);
  }

  async updateItem(
    userId: string,
    itemId: string,
    patch: { quantity?: number; notes?: string | null },
  ) {
    const changes: Row = {};
    if (patch.quantity !== undefined) changes.quantity = patch.quantity;
    if (patch.notes !== undefined) changes.notes = patch.notes;
    const n = await this.db('cart_items').where({ id: itemId, user_id: userId }).update(changes);
    if (n === 0)
      throw new NotFoundError('No se encontro el item del carrito.', 'CART_ITEM_NOT_FOUND');
    return this.get(userId);
  }

  async removeItem(userId: string, itemId: string) {
    const n = await this.db('cart_items').where({ id: itemId, user_id: userId }).del();
    if (n === 0)
      throw new NotFoundError('No se encontro el item del carrito.', 'CART_ITEM_NOT_FOUND');
    return this.get(userId);
  }

  async clear(userId: string): Promise<void> {
    await this.db('cart_items').where({ user_id: userId }).del();
    await this.db('carts')
      .where({ user_id: userId })
      .update({ cafeteria_id: null, updated_at: new Date() });
  }
}

export class KnexOrderRepository implements OrderRepository {
  constructor(private readonly db: Knex) {}

  findById(orderId: string): Promise<Order | null> {
    return loadOrder(this.db, orderId);
  }

  async findByIdempotencyKey(userId: string, key: string): Promise<Order | null> {
    const row = await this.db('idempotency_keys')
      .where({ user_id: userId, scope: CHECKOUT_SCOPE, idempotency_key: key })
      .first();
    return row ? loadOrder(this.db, String(row.resource_id)) : null;
  }

  async createFromCheckout(input: NewOrder): Promise<{ order: Order; replayed: boolean }> {
    const o = input.order;
    return this.db.transaction(async (trx) => {
      // Serializa checkouts del mismo usuario (doble clic, reintentos concurrentes).
      const cart = await trx('carts').where({ user_id: o.buyerId }).forUpdate().first();
      if (input.idempotencyKey) {
        const prev = await trx('idempotency_keys')
          .where({
            user_id: o.buyerId,
            scope: CHECKOUT_SCOPE,
            idempotency_key: input.idempotencyKey,
          })
          .first();
        if (prev)
          return { order: (await loadOrder(trx, String(prev.resource_id)))!, replayed: true };
      }
      const current = cart ? await trx('cart_items').where({ user_id: o.buyerId }) : [];
      const sig = (items: Array<{ productId: string; quantity: number }>) =>
        items
          .map((i) => `${i.productId}x${i.quantity}`)
          .sort()
          .join(',');
      const currentSig = sig(
        current.map((i) => ({ productId: String(i.product_id), quantity: Number(i.quantity) })),
      );
      if (current.length === 0) throw new ConflictError('Tu carrito esta vacio.', 'CART_EMPTY');
      if (currentSig !== sig(input.expectedCartItems)) {
        throw new ConflictError(
          'El carrito cambio durante el checkout. Revisa tu pedido.',
          'CART_CHANGED',
        );
      }

      const now = new Date();
      await trx('orders').insert({
        id: o.id,
        buyer_id: o.buyerId,
        cafeteria_id: o.cafeteriaId,
        status: 'PENDIENTE_PAGO',
        delivery_mode: o.deliveryMode,
        pickup: JSON.stringify(o.pickup),
        dropoff: o.dropoff ? JSON.stringify(o.dropoff) : null,
        distance_meters: o.distanceMeters,
        subtotal_cents: o.breakdown.subtotalCents,
        delivery_fee_cents: o.breakdown.deliveryFeeCents,
        service_fee_cents: o.breakdown.serviceFeeCents,
        total_cents: o.breakdown.totalCents,
        expires_at: o.expiresAt,
        created_at: now,
        updated_at: now,
      });
      await trx('order_items').insert(
        o.items.map((i) => ({
          order_id: o.id,
          product_id: i.productId,
          name: i.name,
          unit_price_cents: i.unitPriceCents,
          quantity: i.quantity,
          notes: i.notes,
          line_total_cents: i.lineTotalCents,
        })),
      );
      await trx('order_status_history').insert({
        order_id: o.id,
        from_status: null,
        to_status: 'PENDIENTE_PAGO',
        actor_id: o.buyerId,
        occurred_at: now,
      });
      await trx('audit_logs').insert({
        actor_id: o.buyerId,
        entity_type: 'ORDER',
        entity_id: o.id,
        action: 'ORDER_CREATED',
        metadata: JSON.stringify({
          totalCents: o.breakdown.totalCents,
          deliveryMode: o.deliveryMode,
        }),
      });
      await insertOutboxEvent(trx, {
        eventType: 'order.created',
        producer: PRODUCER,
        payload: {
          orderId: o.id,
          buyerId: o.buyerId,
          cafeteriaId: o.cafeteriaId,
          deliveryMode: o.deliveryMode,
          totalCents: o.breakdown.totalCents,
          expiresAt: o.expiresAt.toISOString(),
        },
      });
      if (input.idempotencyKey) {
        await trx('idempotency_keys').insert({
          user_id: o.buyerId,
          scope: CHECKOUT_SCOPE,
          idempotency_key: input.idempotencyKey,
          resource_id: o.id,
        });
      }
      await trx('cart_items').where({ user_id: o.buyerId }).del();
      await trx('carts')
        .where({ user_id: o.buyerId })
        .update({ cafeteria_id: null, updated_at: now });
      return { order: (await loadOrder(trx, o.id))!, replayed: false };
    });
  }

  async listByBuyer(
    buyerId: string,
    filter: { status?: OrderStatus; page: number; pageSize: number },
  ) {
    const base = this.db('orders').where({ buyer_id: buyerId });
    if (filter.status) base.andWhere({ status: filter.status });
    const counted = await base.clone().count<{ c: string }[]>('* as c');
    const c = counted[0]?.c ?? 0;
    const rows = await base
      .clone()
      .orderBy('created_at', 'desc')
      .limit(filter.pageSize)
      .offset((filter.page - 1) * filter.pageSize);
    const ids = rows.map((r) => r.id);
    const items = ids.length
      ? await this.db('order_items').whereIn('order_id', ids).orderBy('id')
      : [];
    return {
      items: rows.map((r) =>
        mapOrder(
          r,
          items.filter((i) => i.order_id === r.id),
        ),
      ),
      total: Number(c),
    };
  }

  async listByCafeteria(cafeteriaId: string, statuses: OrderStatus[]): Promise<Order[]> {
    const rows = await this.db('orders')
      .where({ cafeteria_id: cafeteriaId })
      .whereIn('status', statuses)
      .orderBy('paid_at', 'asc');
    const ids = rows.map((r) => r.id);
    const items = ids.length
      ? await this.db('order_items').whereIn('order_id', ids).orderBy('id')
      : [];
    return rows.map((r) =>
      mapOrder(
        r,
        items.filter((i) => i.order_id === r.id),
      ),
    );
  }

  async confirmPayment(input: {
    orderId: string;
    transactionId: string;
    amountCents: number;
    status: 'APPROVED' | 'DECLINED';
    provider: string;
    deliveryCode: { hash: string; salt: string; ciphertext: string };
  }): Promise<ConfirmPaymentOutcome> {
    const result = await this.db.transaction(
      async (trx): Promise<{ kind: ConfirmPaymentOutcome['kind'] }> => {
        // El bloqueo del pedido serializa webhook, cobro directo y cancelación concurrentes.
        const row = await lockOrder(trx, input.orderId);
        const existing = await trx('payments')
          .where({ transaction_id: input.transactionId })
          .first();
        if (existing) return { kind: 'ALREADY_PROCESSED' };

        const record = async (status: string) => {
          await trx('payments').insert({
            id: `pay-${crypto.randomUUID()}`,
            order_id: input.orderId,
            provider: input.provider,
            transaction_id: input.transactionId,
            amount_cents: input.amountCents,
            status,
          });
          if (status === 'REFUND_REQUIRED') {
            // Cobro aprobado que no puede aplicarse (pedido cancelado/expirado/ya pagado): se
            // solicita su devolución de forma trazable, sin tocar el estado del pedido.
            await insertOutboxEvent(trx, {
              eventType: 'order.refund_requested',
              producer: PRODUCER,
              payload: {
                orderId: input.orderId,
                transactionId: input.transactionId,
                amountCents: input.amountCents,
                reason: `Pago recibido con pedido en estado ${String(row.status)}`,
              },
            });
          }
        };

        if (input.status === 'DECLINED') {
          await record('DECLINED');
          return { kind: 'DECLINED' };
        }
        if (row.status !== 'PENDIENTE_PAGO') {
          // Pago aprobado para un pedido no pagable: queda registrado para reembolso manual.
          await record('REFUND_REQUIRED');
          return { kind: 'NOT_PAYABLE' };
        }
        if (toDate(row.expires_at).getTime() <= Date.now()) {
          await record('REFUND_REQUIRED');
          await changeStatus(trx, row, 'EXPIRADO', null, {
            reason: 'Pago recibido fuera de la ventana',
          });
          return { kind: 'EXPIRED' };
        }
        if (Number(row.total_cents) !== input.amountCents) {
          await record('AMOUNT_MISMATCH');
          await trx('audit_logs').insert({
            actor_id: null,
            entity_type: 'ORDER',
            entity_id: input.orderId,
            action: 'PAYMENT_AMOUNT_MISMATCH',
            metadata: JSON.stringify({
              expected: Number(row.total_cents),
              received: input.amountCents,
            }),
          });
          return { kind: 'AMOUNT_MISMATCH' };
        }

        await record('APPROVED');
        const now = new Date();
        await changeStatus(trx, row, 'PAGADO', null, {
          changes: { paid_at: now },
          eventData: { totalCents: Number(row.total_cents), paidAt: now.toISOString() },
        });
        await trx('delivery_codes').insert({
          order_id: input.orderId,
          code_hash: input.deliveryCode.hash,
          salt: input.deliveryCode.salt,
          code_ciphertext: input.deliveryCode.ciphertext,
        });
        await insertOutboxEvent(trx, {
          eventType: 'order.paid',
          producer: PRODUCER,
          payload: {
            orderId: input.orderId,
            buyerId: String(row.buyer_id),
            cafeteriaId: String(row.cafeteria_id),
            deliveryMode: String(row.delivery_mode),
            totalCents: Number(row.total_cents),
            paidAt: now.toISOString(),
          },
        });
        return { kind: 'CONFIRMED' };
      },
    );
    // Los registros de pago rechazado/no aplicable se confirman; el pedido se lee después.
    return {
      kind: result.kind,
      order: (await loadOrder(this.db, input.orderId))!,
    } as ConfirmPaymentOutcome;
  }

  async transitionKitchen(params: {
    orderId: string;
    to: KitchenStatus;
    actorId: string;
    readyForDeliveryEvent?: Record<string, unknown>;
  }): Promise<Order> {
    await this.db.transaction(async (trx) => {
      const row = await lockOrder(trx, params.orderId);
      await changeStatus(trx, row, params.to, params.actorId);
      if (params.to === 'LISTO_PARA_REPARTO' && params.readyForDeliveryEvent) {
        await insertOutboxEvent(trx, {
          eventType: 'order.ready_for_delivery',
          producer: PRODUCER,
          payload: params.readyForDeliveryEvent,
        });
      }
    });
    return (await loadOrder(this.db, params.orderId))!;
  }

  async completePickup(orderId: string, actorId: string): Promise<Order> {
    await this.db.transaction(async (trx) => {
      const row = await lockOrder(trx, orderId);
      if (row.status !== 'LISTO_PARA_RECOJO') {
        throw new ConflictError(
          'El pedido no esta listo para recojo presencial.',
          'INVALID_ORDER_TRANSITION',
        );
      }
      await changeStatus(trx, row, 'COMPLETADO', actorId, {
        reason: 'Recojo presencial confirmado',
      });
    });
    return (await loadOrder(this.db, orderId))!;
  }

  async completeFromDelivery(p: {
    eventId: string;
    orderId: string;
    deliveredAt: string;
  }): Promise<boolean> {
    return this.db.transaction(async (trx) => {
      // Consumidor idempotente: deduplicación por eventId en la misma transacción.
      const inserted = await trx('inbox_events')
        .insert({ event_id: p.eventId, event_type: 'delivery.delivered' })
        .onConflict('event_id')
        .ignore()
        .returning('event_id');
      if (inserted.length === 0) return false;
      const row = await trx('orders').where({ id: p.orderId }).forUpdate().first();
      if (!row || row.status !== 'LISTO_PARA_REPARTO') return false;
      await changeStatus(trx, row, 'COMPLETADO', null, {
        reason: `Entrega confirmada ${p.deliveredAt}`,
      });
      return true;
    });
  }

  async recordNoCourierFound(p: {
    eventId: string;
    orderId: string;
    deliveryId: string;
    rounds: number;
  }): Promise<boolean> {
    return this.db.transaction(async (trx) => {
      const inserted = await trx('inbox_events')
        .insert({ event_id: p.eventId, event_type: 'delivery.sin_repartidor' })
        .onConflict('event_id')
        .ignore()
        .returning('event_id');
      if (inserted.length === 0) return false;
      const row = await trx('orders').where({ id: p.orderId }).forUpdate().first();
      if (!row || row.status !== 'LISTO_PARA_REPARTO') return false;
      await trx('audit_logs').insert({
        actor_id: 'svc:delivery-service',
        entity_type: 'ORDER',
        entity_id: p.orderId,
        action: 'ORDER_DELIVERY_NO_COURIER',
        metadata: JSON.stringify({ deliveryId: p.deliveryId, rounds: p.rounds }),
      });
      return true;
    });
  }

  async cancel(params: {
    orderId: string;
    actorId: string;
    reason: string;
    allowedFrom: OrderStatus[];
  }) {
    let refund: { id: string; amountCents: number; status: RefundStatus } | null = null;
    await this.db.transaction(async (trx) => {
      const row = await lockOrder(trx, params.orderId);
      if (!params.allowedFrom.includes(row.status as OrderStatus)) {
        throw new ConflictError(
          `El pedido no puede cancelarse en estado ${row.status}.`,
          'ORDER_NOT_CANCELLABLE',
        );
      }
      await changeStatus(trx, row, 'CANCELADO', params.actorId, { reason: params.reason });
      if (row.status !== 'PENDIENTE_PAGO') {
        refund = {
          id: `rfd-${crypto.randomUUID()}`,
          amountCents: Number(row.total_cents),
          status: 'SOLICITADO',
        };
        await trx('refunds').insert({
          id: refund.id,
          order_id: params.orderId,
          amount_cents: refund.amountCents,
          status: 'SOLICITADO',
          reason: params.reason,
        });
        await insertOutboxEvent(trx, {
          eventType: 'order.refund_requested',
          producer: PRODUCER,
          payload: {
            orderId: params.orderId,
            refundId: refund.id,
            amountCents: refund.amountCents,
          },
        });
      }
    });
    return { order: (await loadOrder(this.db, params.orderId))!, refund };
  }

  async expireOverdue(now: Date): Promise<number> {
    const due = await this.db('orders')
      .where({ status: 'PENDIENTE_PAGO' })
      .andWhere('expires_at', '<=', now)
      .select('id')
      .limit(100);
    let expired = 0;
    for (const { id } of due) {
      await this.db.transaction(async (trx) => {
        const row = await trx('orders').where({ id }).forUpdate().first();
        if (row?.status === 'PENDIENTE_PAGO' && toDate(row.expires_at) <= now) {
          await changeStatus(trx, row, 'EXPIRADO', null, { reason: 'Ventana de pago vencida' });
          expired += 1;
        }
      });
    }
    return expired;
  }

  async getDeliveryCodeCipher(orderId: string) {
    const row = await this.db('delivery_codes').where({ order_id: orderId }).first();
    return row
      ? {
          ciphertext: String(row.code_ciphertext),
          usedAt: row.used_at ? toDate(row.used_at) : null,
        }
      : null;
  }

  async verifyDeliveryCode(
    orderId: string,
    check: (hash: string, salt: string) => boolean,
    maxAttempts: number,
  ): Promise<'VALID' | 'INVALID' | 'LOCKED' | 'ALREADY_USED' | 'NOT_FOUND' | 'NOT_DELIVERABLE'> {
    return this.db.transaction(async (trx) => {
      const order = await trx('orders').where({ id: orderId }).first();
      if (!order) return 'NOT_FOUND';
      if (order.delivery_mode !== 'DELIVERY' || order.status !== 'LISTO_PARA_REPARTO')
        return 'NOT_DELIVERABLE';
      const code = await trx('delivery_codes').where({ order_id: orderId }).forUpdate().first();
      if (!code) return 'NOT_FOUND';
      if (code.used_at) return 'ALREADY_USED';
      if (Number(code.failed_attempts) >= maxAttempts) return 'LOCKED';
      if (!check(String(code.code_hash), String(code.salt))) {
        await trx('delivery_codes').where({ order_id: orderId }).increment('failed_attempts', 1);
        await trx('audit_logs').insert({
          actor_id: 'svc:delivery-service',
          entity_type: 'ORDER',
          entity_id: orderId,
          action: 'DELIVERY_CODE_REJECTED',
        });
        return Number(code.failed_attempts) + 1 >= maxAttempts ? 'LOCKED' : 'INVALID';
      }
      await trx('delivery_codes').where({ order_id: orderId }).update({ used_at: new Date() });
      await trx('audit_logs').insert({
        actor_id: 'svc:delivery-service',
        entity_type: 'ORDER',
        entity_id: orderId,
        action: 'DELIVERY_CODE_VERIFIED',
      });
      return 'VALID';
    });
  }
}
