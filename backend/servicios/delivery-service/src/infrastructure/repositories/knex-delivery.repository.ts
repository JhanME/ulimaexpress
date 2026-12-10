import crypto from 'crypto';
import { Knex } from 'knex';
import { AppError, ConflictError, insertOutboxEvent, NotFoundError } from '@ulexpress/shared';
import {
  AbandonmentReason,
  AvailabilityStatus,
  CourierProfile,
  Delivery,
  DeliveryEvent,
  DeliveryOffer,
  GeoPoint,
  IncidentType,
  OfferStatus,
  Place,
} from '../../domain/entities/delivery.entity';
import {
  AcceptOfferResult,
  CourierRepository,
  CourierRoleSyncRepository,
  DeliveryRequest,
  DeliveryRequestRepository,
  DeliveryRepository,
  OfferRepository,
} from '../../domain/ports/repositories';
import { plainWriteTx, WriteTx } from '../lease/writer-lease';

const ACCEPT_OFFER_SCOPE = 'delivery-offer.accept';

function parseJson<T>(val: T | string): T {
  return typeof val === 'string' ? (JSON.parse(val) as T) : val;
}

/** Convierte Date | string ISO a Date sin perder milisegundos (String(Date) los descarta). */
function toDate(val: unknown): Date {
  return val instanceof Date ? val : new Date(String(val));
}

function mapCourierRow(row: Record<string, unknown>): CourierProfile {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    fullName: String(row.full_name),
    enabled: Boolean(row.enabled),
    availability: row.availability as AvailabilityStatus,
    locationConsent: Boolean(row.location_consent),
    activeDeliveryId: row.active_delivery_id ? String(row.active_delivery_id) : null,
    updatedAt: toDate(row.updated_at),
  };
}

function mapDeliveryRow(row: Record<string, unknown>): Delivery {
  return {
    id: String(row.id),
    orderId: String(row.order_id),
    buyerId: String(row.buyer_id),
    courierId: row.courier_id ? String(row.courier_id) : null,
    status: row.status as Delivery['status'],
    pickup: parseJson<Place>(row.pickup as Place | string),
    dropoff: parseJson<Place>(row.dropoff as Place | string),
    assignedAt: row.assigned_at ? toDate(row.assigned_at) : null,
    estimatedArrivalAt: row.estimated_arrival_at ? toDate(row.estimated_arrival_at) : null,
    otpFailedAttempts: Number(row.otp_failed_attempts ?? 0),
    updatedAt: toDate(row.updated_at),
  };
}

export class KnexCourierRepository implements CourierRepository {
  constructor(
    private readonly db: Knex,
    private readonly tx: WriteTx = plainWriteTx(db),
  ) {}

  async findByUserId(userId: string): Promise<CourierProfile | null> {
    const row = await this.db('couriers').where({ user_id: userId }).first();
    return row ? mapCourierRow(row) : null;
  }

  async findOrCreateByUserId(userId: string, fullName: string): Promise<CourierProfile> {
    const existing = await this.findByUserId(userId);
    if (existing) return existing;

    const id = `courier-${crypto.randomUUID()}`;
    const [inserted] = await this.tx((trx) =>
      trx('couriers')
        .insert({
          id,
          user_id: userId,
          full_name: fullName,
          enabled: true,
          availability: 'NO_DISPONIBLE',
          location_consent: false,
        })
        .onConflict('user_id')
        .merge({ updated_at: new Date() })
        .returning('*'),
    );

    return mapCourierRow(inserted);
  }

  async updateAvailability(
    courierId: string,
    availability: AvailabilityStatus,
    locationConsent: boolean,
  ): Promise<CourierProfile> {
    const [updated] = await this.tx((trx) =>
      trx('couriers')
        .where({ id: courierId })
        .update({
          availability,
          location_consent: locationConsent,
          updated_at: new Date(),
        })
        .returning('*'),
    );
    return mapCourierRow(updated);
  }

  async saveLocation(courierId: string, location: GeoPoint): Promise<void> {
    await this.tx((trx) =>
      trx('courier_locations')
        .insert({
          courier_id: courierId,
          latitude: location.latitude,
          longitude: location.longitude,
          accuracy_meters: location.accuracyMeters ?? null,
          captured_at: new Date(location.capturedAt),
          updated_at: new Date(),
        })
        .onConflict('courier_id')
        .merge({
          latitude: location.latitude,
          longitude: location.longitude,
          accuracy_meters: location.accuracyMeters ?? null,
          captured_at: new Date(location.capturedAt),
          updated_at: new Date(),
        }),
    );
  }

  async getLatestLocation(courierId: string): Promise<GeoPoint | null> {
    const row = await this.db('courier_locations').where({ courier_id: courierId }).first();
    if (!row) return null;
    return {
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
      ...(row.accuracy_meters !== null ? { accuracyMeters: Number(row.accuracy_meters) } : {}),
      capturedAt: new Date(row.captured_at).toISOString(),
    };
  }
}

export class KnexOfferRepository implements OfferRepository {
  constructor(
    private readonly db: Knex,
    private readonly tx: WriteTx = plainWriteTx(db),
  ) {}

  async listForCourier(courierId: string, status: OfferStatus): Promise<DeliveryOffer[]> {
    const now = new Date();
    const rejectedByMe = this.db('delivery_offer_rejections')
      .select('offer_id')
      .where({ courier_id: courierId });
    const query = this.db('delivery_offers as o').select('o.*').orderBy('o.created_at', 'desc');

    switch (status) {
      case 'PENDING':
        // Bandeja vigente: nunca vencidas, nunca asignadas, nunca rechazadas por este repartidor.
        query
          .where('o.status', 'PENDING')
          .andWhere('o.expires_at', '>', now)
          .whereNull('o.courier_id')
          .whereNotIn('o.id', rejectedByMe);
        break;
      case 'ACCEPTED':
        query.where({ 'o.status': 'ACCEPTED', 'o.courier_id': courierId });
        break;
      case 'REJECTED':
        query
          .where((qb) =>
            qb
              .whereIn('o.id', rejectedByMe)
              .orWhere((q) => q.where({ 'o.status': 'REJECTED', 'o.courier_id': courierId })),
          )
          .limit(50);
        break;
      case 'EXPIRED':
        // Incluye las vencidas que el barrido aún no marcó.
        query
          .where((qb) =>
            qb
              .where('o.status', 'EXPIRED')
              .orWhere((q) => q.where('o.status', 'PENDING').andWhere('o.expires_at', '<=', now)),
          )
          .andWhere((qb) => qb.whereNull('o.courier_id').orWhere('o.courier_id', courierId))
          .limit(50);
        break;
      default:
        query
          .where('o.status', status)
          .andWhere((qb) => qb.whereNull('o.courier_id').orWhere('o.courier_id', courierId))
          .limit(50);
    }

    const rows = await query;
    return rows.map((row) => {
      const expiresAt = toDate(row.expires_at);
      let effective = row.status as OfferStatus;
      if (status === 'REJECTED') effective = 'REJECTED';
      else if (effective === 'PENDING' && expiresAt.getTime() <= now.getTime())
        effective = 'EXPIRED';
      return {
        id: String(row.id),
        deliveryId: String(row.delivery_id),
        orderId: String(row.order_id),
        courierId: row.courier_id ? String(row.courier_id) : null,
        pickup: parseJson<Place>(row.pickup),
        dropoff: parseJson<Place>(row.dropoff),
        distanceMeters: Number(row.distance_meters),
        estimatedMinutes: Number(row.estimated_minutes),
        compensationCents: Number(row.compensation_cents),
        currency: 'PEN',
        status: effective,
        expiresAt,
      };
    });
  }

  async expireOverdue(now: Date): Promise<string[]> {
    return this.tx(async (trx) => {
      // UPDATE condicional: una oferta aceptada en paralelo (lock de fila en accept) ya no está
      // PENDING cuando PostgreSQL reevalúa el WHERE, así que no se expira.
      const expired: Array<{ id: string; delivery_id: string; order_id: string }> = await trx(
        'delivery_offers',
      )
        .where('status', 'PENDING')
        .andWhere('expires_at', '<=', now)
        .update({ status: 'EXPIRED' })
        .returning(['id', 'delivery_id', 'order_id']);
      if (expired.length > 0) {
        await trx('audit_logs').insert(
          expired.map((o) => ({
            actor_id: 'svc:delivery-service',
            entity_type: 'DELIVERY_OFFER',
            entity_id: o.id,
            action: 'DELIVERY_OFFER_EXPIRED',
            metadata: JSON.stringify({ deliveryId: o.delivery_id, orderId: o.order_id }),
          })),
        );
      }
      return expired.map((o) => o.id);
    });
  }

  /**
   * ADR de aceptación exclusiva. Garantías (en este orden):
   * 1. `SELECT ... FOR UPDATE` sobre la oferta serializa a los repartidores que compiten.
   * 2. Con Idempotency-Key, la búsqueda se hace DESPUÉS del bloqueo: un reintento concurrente
   *    con la misma clave espera al primero y luego reproduce su resultado.
   * 3. UPDATE condicional (`status = BUSCANDO_REPARTIDOR AND courier_id IS NULL`) e índices
   *    únicos parciales impiden una segunda asignación activa aunque falle la lógica anterior.
   * 4. Asignación, estado OCUPADO, evento, auditoría y outbox se confirman en una sola transacción.
   */
  async acceptOfferAtomically(params: {
    offerId: string;
    courierId: string;
    actorUserId: string;
    idempotencyKey?: string;
  }): Promise<AcceptOfferResult> {
    try {
      return await this.tx((trx) => this.acceptInTransaction(trx, params));
    } catch (err) {
      if (err instanceof ConflictError) {
        // Auditoría del intento rechazado (fuera de la transacción revertida).
        await this.tx((trx) =>
          trx('audit_logs').insert({
            actor_id: params.actorUserId,
            entity_type: 'DELIVERY_OFFER',
            entity_id: params.offerId,
            action: 'DELIVERY_OFFER_ACCEPT_REJECTED',
            metadata: JSON.stringify({ courierId: params.courierId, code: err.code }),
          }),
        ).catch(() => undefined);
      }
      throw err;
    }
  }

  private async acceptInTransaction(
    trx: Knex.Transaction,
    params: { offerId: string; courierId: string; actorUserId: string; idempotencyKey?: string },
  ): Promise<AcceptOfferResult> {
    const offer = await trx('delivery_offers').where({ id: params.offerId }).forUpdate().first();

    if (!offer) {
      throw new NotFoundError('No se encontro la oportunidad de entrega.');
    }

    if (params.idempotencyKey) {
      const previous = await trx('idempotency_keys')
        .where({
          user_id: params.actorUserId,
          scope: ACCEPT_OFFER_SCOPE,
          idempotency_key: params.idempotencyKey,
        })
        .first();
      if (previous) {
        if (previous.resource_id !== params.offerId) {
          throw new AppError(
            422,
            'IDEMPOTENCY_KEY_REUSED',
            'La Idempotency-Key ya se uso para otra oportunidad.',
          );
        }
        await trx('audit_logs').insert({
          actor_id: params.actorUserId,
          entity_type: 'DELIVERY_OFFER',
          entity_id: params.offerId,
          action: 'DELIVERY_OFFER_ACCEPT_REPLAYED',
          metadata: JSON.stringify({ courierId: params.courierId }),
        });
        return {
          delivery: mapDeliveryRow(parseJson<Record<string, unknown>>(previous.response_body)),
          replayed: true,
        };
      }
    }

    // El listado vigente es solo una ayuda de UI: la regla se valida aquí, bajo el lock.
    if (offer.status === 'ACCEPTED') {
      throw new ConflictError(
        'Otro repartidor acepto esta oportunidad primero.',
        'OFFER_ALREADY_ASSIGNED',
      );
    }
    if (offer.status === 'EXPIRED' || toDate(offer.expires_at).getTime() <= Date.now()) {
      throw new ConflictError('La oportunidad de entrega expiro.', 'OFFER_EXPIRED');
    }
    if (offer.status !== 'PENDING') {
      throw new ConflictError('La oportunidad ya no esta disponible.', 'OFFER_NOT_AVAILABLE');
    }
    const rejected = await trx('delivery_offer_rejections')
      .where({ offer_id: params.offerId, courier_id: params.courierId })
      .first();
    if (rejected) {
      throw new ConflictError('Ya rechazaste esta oportunidad.', 'OFFER_REJECTED_BY_COURIER');
    }

    const courier = await trx('couriers').where({ id: params.courierId }).forUpdate().first();

    if (!courier || !courier.enabled) {
      throw new ConflictError('El repartidor no esta habilitado.', 'COURIER_NOT_ELIGIBLE');
    }

    if (courier.active_delivery_id !== null || courier.availability === 'OCUPADO') {
      throw new ConflictError(
        'No puedes aceptar otra entrega mientras tengas una entrega activa.',
        'COURIER_HAS_ACTIVE_DELIVERY',
      );
    }

    if (courier.availability !== 'DISPONIBLE') {
      throw new ConflictError(
        'Debes estar DISPONIBLE para aceptar oportunidades.',
        'COURIER_NOT_AVAILABLE',
      );
    }

    const now = new Date();
    const updatedDeliveries = await trx('deliveries')
      .where({ id: offer.delivery_id, status: 'BUSCANDO_REPARTIDOR' })
      .whereNull('courier_id')
      .update({
        courier_id: params.courierId,
        status: 'ASIGNADO',
        assigned_at: now,
        estimated_arrival_at: new Date(now.getTime() + Number(offer.estimated_minutes) * 60000),
        updated_at: now,
      })
      .returning('*');

    const deliveryRow = updatedDeliveries[0];
    if (!deliveryRow) {
      throw new ConflictError(
        'Otro repartidor acepto esta oportunidad primero.',
        'OFFER_ALREADY_ASSIGNED',
      );
    }

    await trx('delivery_offers').where({ id: offer.id }).update({
      status: 'ACCEPTED',
      courier_id: params.courierId,
    });

    await trx('delivery_offers')
      .where({ delivery_id: offer.delivery_id, status: 'PENDING' })
      .whereNot({ id: offer.id })
      .update({ status: 'INVALIDATED' });

    await trx('couriers').where({ id: params.courierId }).update({
      availability: 'OCUPADO',
      active_delivery_id: deliveryRow.id,
      updated_at: now,
    });

    await trx('delivery_events').insert({
      delivery_id: deliveryRow.id,
      status: 'ASIGNADO',
      label: 'Repartidor asignado',
      actor_id: params.actorUserId,
      occurred_at: now,
    });

    await trx('audit_logs').insert({
      actor_id: params.actorUserId,
      entity_type: 'DELIVERY',
      entity_id: deliveryRow.id,
      action: 'DELIVERY_ASSIGNED',
      metadata: JSON.stringify({ courierId: params.courierId, offerId: offer.id }),
    });

    await insertOutboxEvent(trx, {
      eventType: 'delivery.assigned',
      producer: 'delivery-service',
      payload: {
        deliveryId: deliveryRow.id,
        orderId: deliveryRow.order_id,
        courierId: params.courierId,
        assignedAt: now.toISOString(),
      },
    });

    if (params.idempotencyKey) {
      await trx('idempotency_keys').insert({
        user_id: params.actorUserId,
        scope: ACCEPT_OFFER_SCOPE,
        idempotency_key: params.idempotencyKey,
        resource_id: offer.id,
        response_status: 200,
        response_body: JSON.stringify(deliveryRow),
      });
    }

    return { delivery: mapDeliveryRow(deliveryRow), replayed: false };
  }

  async rejectOffer(offerId: string, courierId: string, actorUserId: string): Promise<void> {
    await this.tx(async (trx) => {
      const offer = await trx('delivery_offers').where({ id: offerId }).forUpdate().first();
      if (!offer) {
        throw new NotFoundError('No se encontro la oportunidad de entrega.');
      }
      const already = await trx('delivery_offer_rejections')
        .where({ offer_id: offerId, courier_id: courierId })
        .first();
      if (already) return; // idempotente
      if (offer.status === 'ACCEPTED') {
        throw new ConflictError('La oportunidad ya fue asignada.', 'OFFER_ALREADY_ASSIGNED');
      }
      if (offer.status === 'EXPIRED' || toDate(offer.expires_at).getTime() <= Date.now()) {
        throw new ConflictError('La oportunidad de entrega expiro.', 'OFFER_EXPIRED');
      }
      if (offer.status !== 'PENDING') {
        throw new ConflictError('La oportunidad ya no esta disponible.', 'OFFER_NOT_AVAILABLE');
      }
      await trx('delivery_offer_rejections').insert({ offer_id: offerId, courier_id: courierId });
      await trx('audit_logs').insert({
        actor_id: actorUserId,
        entity_type: 'DELIVERY_OFFER',
        entity_id: offerId,
        action: 'DELIVERY_OFFER_REJECTED',
        metadata: JSON.stringify({ courierId }),
      });
    });
  }
}

export class KnexDeliveryRepository implements DeliveryRepository {
  constructor(
    private readonly db: Knex,
    private readonly tx: WriteTx = plainWriteTx(db),
  ) {}

  async findById(deliveryId: string): Promise<Delivery | null> {
    const row = await this.db('deliveries').where({ id: deliveryId }).first();
    return row ? mapDeliveryRow(row) : null;
  }

  async listEvents(deliveryId: string): Promise<DeliveryEvent[]> {
    const rows = await this.db('delivery_events')
      .where({ delivery_id: deliveryId })
      .orderBy('occurred_at', 'asc');
    return rows.map((r) => ({
      status: r.status as Delivery['status'],
      occurredAt: new Date(r.occurred_at),
      label: String(r.label),
      actorId: r.actor_id ? String(r.actor_id) : null,
    }));
  }

  async transitionStatus(params: {
    deliveryId: string;
    courierId: string;
    actorUserId: string;
    expectedFrom: Delivery['status'];
    toStatus: Delivery['status'];
    eventLabel: string;
  }): Promise<Delivery> {
    return this.tx(async (trx) => {
      const now = new Date();
      const updated = await trx('deliveries')
        .where({
          id: params.deliveryId,
          courier_id: params.courierId,
          status: params.expectedFrom,
        })
        .update({ status: params.toStatus, updated_at: now })
        .returning('*');

      const row = updated[0];
      if (!row) {
        throw new ConflictError(
          'La entrega no permite esta accion en su estado actual.',
          'INVALID_DELIVERY_TRANSITION',
        );
      }

      await trx('delivery_events').insert({
        delivery_id: params.deliveryId,
        status: params.toStatus,
        label: params.eventLabel,
        actor_id: params.actorUserId,
        occurred_at: now,
      });

      await insertOutboxEvent(trx, {
        eventType: `delivery.${params.toStatus.toLowerCase()}`,
        producer: 'delivery-service',
        payload: {
          deliveryId: row.id,
          orderId: row.order_id,
          status: params.toStatus,
          occurredAt: now.toISOString(),
        },
      });

      return mapDeliveryRow(row);
    });
  }

  async incrementOtpAttempts(deliveryId: string): Promise<number> {
    const [updated] = await this.tx((trx) =>
      trx('deliveries')
        .where({ id: deliveryId })
        .increment('otp_failed_attempts', 1)
        .returning('otp_failed_attempts'),
    );
    return Number(updated?.otp_failed_attempts ?? 0);
  }

  async confirmDelivered(params: {
    deliveryId: string;
    courierId: string;
    actorUserId: string;
  }): Promise<Delivery> {
    return this.tx(async (trx) => {
      const now = new Date();
      const updated = await trx('deliveries')
        .where({
          id: params.deliveryId,
          courier_id: params.courierId,
          status: 'EN_CAMINO',
        })
        .update({
          status: 'ENTREGADO',
          updated_at: now,
        })
        .returning('*');

      const row = updated[0];
      if (!row) {
        throw new ConflictError(
          'La entrega no permite confirmacion en su estado actual.',
          'INVALID_DELIVERY_TRANSITION',
        );
      }

      await trx('couriers').where({ id: params.courierId }).update({
        availability: 'NO_DISPONIBLE',
        location_consent: false,
        active_delivery_id: null,
        updated_at: now,
      });

      await trx('delivery_events').insert({
        delivery_id: params.deliveryId,
        status: 'ENTREGADO',
        label: 'Entrega confirmada',
        actor_id: params.actorUserId,
        occurred_at: now,
      });

      await trx('audit_logs').insert({
        actor_id: params.actorUserId,
        entity_type: 'DELIVERY',
        entity_id: params.deliveryId,
        action: 'DELIVERY_CONFIRMED',
      });

      await insertOutboxEvent(trx, {
        eventType: 'delivery.delivered',
        producer: 'delivery-service',
        payload: {
          deliveryId: row.id,
          orderId: row.order_id,
          courierId: params.courierId,
          deliveredAt: now.toISOString(),
        },
      });

      return mapDeliveryRow(row);
    });
  }

  async abandonBeforePickup(params: {
    deliveryId: string;
    courierId: string;
    actorUserId: string;
    reason: AbandonmentReason;
    notes?: string;
  }): Promise<void> {
    await this.tx(async (trx) => {
      const now = new Date();
      const updated = await trx('deliveries')
        .where({
          id: params.deliveryId,
          courier_id: params.courierId,
          status: 'ASIGNADO',
        })
        .update({
          courier_id: null,
          status: 'BUSCANDO_REPARTIDOR',
          assigned_at: null,
          estimated_arrival_at: null,
          updated_at: now,
        })
        .returning('*');

      const row = updated[0];
      if (!row) {
        throw new ConflictError(
          'Solo se puede abandonar una entrega antes del recojo.',
          'INVALID_DELIVERY_TRANSITION',
        );
      }

      await trx('couriers').where({ id: params.courierId }).update({
        availability: 'NO_DISPONIBLE',
        location_consent: false,
        active_delivery_id: null,
        updated_at: now,
      });

      await trx('delivery_events').insert({
        delivery_id: params.deliveryId,
        status: 'BUSCANDO_REPARTIDOR',
        label: 'Entrega liberada antes del recojo',
        actor_id: params.actorUserId,
        occurred_at: now,
      });

      await trx('audit_logs').insert({
        actor_id: params.actorUserId,
        entity_type: 'DELIVERY',
        entity_id: params.deliveryId,
        action: 'DELIVERY_ABANDONED',
        metadata: JSON.stringify({ reason: params.reason, notes: params.notes }),
      });

      await insertOutboxEvent(trx, {
        eventType: 'delivery.abandoned',
        producer: 'delivery-service',
        payload: {
          deliveryId: row.id,
          orderId: row.order_id,
          reason: params.reason,
        },
      });
    });
  }

  async suspendForIncident(params: {
    deliveryId: string;
    courierId: string;
    actorUserId: string;
    type: IncidentType;
    description: string;
    evidenceUrls?: string[];
  }) {
    return this.tx(async (trx) => {
      const now = new Date();
      const updated = await trx('deliveries')
        .where({ id: params.deliveryId, courier_id: params.courierId })
        .whereIn('status', ['RECOGIDO', 'EN_CAMINO'])
        .update({
          status: 'EN_INCIDENCIA',
          updated_at: now,
        })
        .returning('*');

      const row = updated[0];
      if (!row) {
        throw new ConflictError(
          'Solo se puede suspender por incidencia despues del recojo.',
          'INVALID_DELIVERY_TRANSITION',
        );
      }

      const incidentId = `incident-${crypto.randomUUID()}`;
      await trx('delivery_incidents').insert({
        id: incidentId,
        delivery_id: params.deliveryId,
        courier_id: params.courierId,
        type: params.type,
        description: params.description,
        evidence_urls: JSON.stringify(params.evidenceUrls ?? []),
        created_at: now,
      });

      await trx('delivery_events').insert({
        delivery_id: params.deliveryId,
        status: 'EN_INCIDENCIA',
        label: 'Entrega suspendida por incidencia',
        actor_id: params.actorUserId,
        occurred_at: now,
      });

      await insertOutboxEvent(trx, {
        eventType: 'delivery.incident_reported',
        producer: 'delivery-service',
        payload: {
          incidentId,
          deliveryId: params.deliveryId,
          orderId: row.order_id,
          type: params.type,
          createdAt: now.toISOString(),
        },
      });

      return {
        incidentId,
        deliveryId: params.deliveryId,
        deliveryStatus: 'EN_INCIDENCIA' as const,
        createdAt: now,
      };
    });
  }
}

export class KnexDeliveryRequestRepository implements DeliveryRequestRepository {
  constructor(
    private readonly db: Knex,
    private readonly tx: WriteTx = plainWriteTx(db),
  ) {}

  async createFromOrderEvent(eventId: string, r: DeliveryRequest, offerTtlMinutes: number) {
    return this.tx(async (trx) => {
      // Deduplicación por eventId (consumidor idempotente) en la misma transacción.
      const inserted = await trx('inbox_events')
        .insert({ event_id: eventId, event_type: 'order.ready_for_delivery' })
        .onConflict('event_id')
        .ignore()
        .returning('event_id');
      if (inserted.length === 0) return { created: false };

      // Un pedido no genera una segunda entrega mientras exista una no cancelada.
      const existing = await trx('deliveries')
        .where({ order_id: r.orderId })
        .whereNot({ status: 'CANCELADO' })
        .first();
      if (existing) return { created: false, deliveryId: String(existing.id) };

      const now = new Date();
      const deliveryId = `delivery-${crypto.randomUUID()}`;
      const offerId = `offer-${crypto.randomUUID()}`;
      await trx('deliveries').insert({
        id: deliveryId,
        order_id: r.orderId,
        buyer_id: r.buyerId,
        status: 'BUSCANDO_REPARTIDOR',
        pickup: JSON.stringify(r.pickup),
        dropoff: JSON.stringify(r.dropoff),
        updated_at: now,
      });
      await trx('delivery_offers').insert({
        id: offerId,
        delivery_id: deliveryId,
        order_id: r.orderId,
        pickup: JSON.stringify(r.pickup),
        dropoff: JSON.stringify(r.dropoff),
        distance_meters: r.distanceMeters,
        estimated_minutes: r.estimatedMinutes,
        compensation_cents: r.compensationCents,
        currency: 'PEN',
        status: 'PENDING',
        expires_at: new Date(now.getTime() + offerTtlMinutes * 60_000),
      });
      await trx('delivery_events').insert({
        delivery_id: deliveryId,
        status: 'BUSCANDO_REPARTIDOR',
        label: 'Buscando repartidor',
        // Origen automático: order.ready_for_delivery de order-service (mismo actor que la auditoría).
        actor_id: 'svc:order-service',
        occurred_at: now,
      });
      await trx('audit_logs').insert({
        actor_id: 'svc:order-service',
        entity_type: 'DELIVERY',
        entity_id: deliveryId,
        action: 'DELIVERY_REQUESTED',
        metadata: JSON.stringify({ orderId: r.orderId, offerId, eventId }),
      });
      return { created: true, deliveryId, offerId };
    });
  }
}

export class KnexCourierRoleSyncRepository implements CourierRoleSyncRepository {
  constructor(
    private readonly db: Knex,
    private readonly tx: WriteTx = plainWriteTx(db),
  ) {}

  async applyCourierRoleUpdate(
    eventId: string,
    userId: string,
    courierEnabled: boolean,
  ): Promise<boolean> {
    return this.tx(async (trx) => {
      const inserted = await trx('inbox_events')
        .insert({ event_id: eventId, event_type: 'user.courier_role_updated' })
        .onConflict('event_id')
        .ignore()
        .returning('event_id');
      if (inserted.length === 0) return false;

      // Si nunca operó como repartidor no hay perfil: se creará habilitado en su primer uso.
      const courier = await trx('couriers').where({ user_id: userId }).forUpdate().first();
      if (!courier) return true;

      const patch: Record<string, unknown> = { enabled: courierEnabled, updated_at: new Date() };
      // Al deshabilitar se retira de la bandeja; una entrega ya en curso no se interrumpe.
      if (!courierEnabled && courier.availability === 'DISPONIBLE') {
        patch.availability = 'NO_DISPONIBLE';
      }
      await trx('couriers').where({ id: courier.id }).update(patch);
      await trx('audit_logs').insert({
        actor_id: 'svc:user-service',
        entity_type: 'COURIER',
        entity_id: String(courier.id),
        action: courierEnabled ? 'COURIER_ENABLED' : 'COURIER_DISABLED',
        metadata: JSON.stringify({ userId, eventId }),
      });
      return true;
    });
  }
}
