import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  RateLimitError,
  UserRole,
} from '@ulexpress/shared';
import {
  AbandonmentReason,
  ACTIVE_DELIVERY_STATUSES,
  Delivery,
  GeoPoint,
  IncidentType,
} from '../../domain/entities/delivery.entity';
import {
  CourierRepository,
  DeliveryRepository,
  OrderOtpValidatorPort,
} from '../../domain/ports/repositories';

export interface TrackingResponseDto {
  deliveryId: string;
  status: Delivery['status'];
  estimatedArrivalAt: string | null;
  courierLocation: GeoPoint | null;
  events: Array<{
    status: Delivery['status'];
    occurredAt: string;
    label: string;
    /** Quién originó el evento, sin IDs ni datos personales; null si no hay actor verificable. */
    actorLabel: ActorLabel | null;
  }>;
}

/** ESC-REP-TRAZ-01: etiquetas visibles del actor de un evento de seguimiento. */
export const ACTOR_LABELS = {
  self: 'Tú (repartidor)',
  courier: 'Repartidor asignado',
  system: 'Sistema',
} as const;
export type ActorLabel = (typeof ACTOR_LABELS)[keyof typeof ACTOR_LABELS];

/** Prefijo de actor_id de los eventos automáticos (p. ej. `svc:order-service`). */
export const SYSTEM_ACTOR_PREFIX = 'svc:';

/**
 * Deriva la etiqueta del actor registrado en delivery_events.
 * - `svc:*` -> Sistema (origen automático identificado).
 * - Usuario con perfil de repartidor: «Tú (repartidor)» si es quien consulta; si no, «Repartidor
 *   asignado» (solo el repartidor asignado en ese momento puede registrar esos eventos).
 * - Sin actor (eventos anteriores a este cambio) o actor no reconocible -> null.
 */
export function actorLabelFor(
  actorId: string | null,
  viewerUserId: string,
  actorIsCourier: boolean,
): ActorLabel | null {
  if (!actorId) return null;
  if (actorId.startsWith(SYSTEM_ACTOR_PREFIX)) return ACTOR_LABELS.system;
  if (!actorIsCourier) return null;
  return actorId === viewerUserId ? ACTOR_LABELS.self : ACTOR_LABELS.courier;
}

export class DeliveryService {
  constructor(
    private readonly deliveries: DeliveryRepository,
    private readonly couriers: CourierRepository,
    private readonly otpValidator: OrderOtpValidatorPort,
    private readonly maxOtpAttempts = 5,
  ) {}

  private async requireAssignedCourier(userId: string, deliveryId: string) {
    const delivery = await this.deliveries.findById(deliveryId);
    if (!delivery) {
      throw new NotFoundError('No se encontro la entrega solicitada.');
    }
    const courier = await this.couriers.findByUserId(userId);
    if (!courier || delivery.courierId !== courier.id) {
      throw new ForbiddenError('No tienes permiso para operar sobre esta entrega.');
    }
    return { delivery, courier };
  }

  async getDelivery(userId: string, roles: UserRole[], deliveryId: string): Promise<Delivery> {
    const delivery = await this.deliveries.findById(deliveryId);
    if (!delivery) {
      throw new NotFoundError('No se encontro la entrega solicitada.');
    }

    const isPrivileged = roles.includes('ADMIN') || roles.includes('SUPPORT');
    const isBuyer = delivery.buyerId === userId;
    const courier = await this.couriers.findByUserId(userId);
    const isAssignedCourier = courier !== null && delivery.courierId === courier.id;

    if (!isPrivileged && !isBuyer && !isAssignedCourier) {
      throw new ForbiddenError('No tienes permiso para consultar esta entrega.');
    }

    return delivery;
  }

  async markPickedUp(userId: string, deliveryId: string): Promise<Delivery> {
    const { delivery, courier } = await this.requireAssignedCourier(userId, deliveryId);
    if (delivery.status !== 'ASIGNADO') {
      throw new ConflictError(
        'La entrega no permite registrar recojo en su estado actual.',
        'INVALID_DELIVERY_TRANSITION',
      );
    }

    return this.deliveries.transitionStatus({
      deliveryId,
      courierId: courier.id,
      actorUserId: userId,
      expectedFrom: 'ASIGNADO',
      toStatus: 'RECOGIDO',
      eventLabel: 'Pedido recogido',
    });
  }

  async startTrip(userId: string, deliveryId: string): Promise<Delivery> {
    const { delivery, courier } = await this.requireAssignedCourier(userId, deliveryId);
    if (delivery.status !== 'RECOGIDO') {
      throw new ConflictError(
        'La entrega no permite iniciar traslado en su estado actual.',
        'INVALID_DELIVERY_TRANSITION',
      );
    }

    return this.deliveries.transitionStatus({
      deliveryId,
      courierId: courier.id,
      actorUserId: userId,
      expectedFrom: 'RECOGIDO',
      toStatus: 'EN_CAMINO',
      eventLabel: 'Pedido en camino',
    });
  }

  async getTracking(
    userId: string,
    roles: UserRole[],
    deliveryId: string,
  ): Promise<TrackingResponseDto> {
    const delivery = await this.getDelivery(userId, roles, deliveryId);
    const events = await this.deliveries.listEvents(deliveryId);
    // Actores de usuario con perfil de repartidor (lectura: la atiende también el respaldo).
    const userActors = [
      ...new Set(
        events
          .map((e) => e.actorId)
          .filter((id): id is string => id !== null && !id.startsWith(SYSTEM_ACTOR_PREFIX)),
      ),
    ];
    const courierActors = new Set<string>();
    for (const actorId of userActors) {
      if (await this.couriers.findByUserId(actorId)) courierActors.add(actorId);
    }

    let courierLocation: GeoPoint | null = null;
    if (delivery.courierId && ACTIVE_DELIVERY_STATUSES.has(delivery.status)) {
      courierLocation = await this.couriers.getLatestLocation(delivery.courierId);
    }

    return {
      deliveryId: delivery.id,
      status: delivery.status,
      estimatedArrivalAt: delivery.estimatedArrivalAt
        ? delivery.estimatedArrivalAt.toISOString()
        : null,
      courierLocation,
      events: events.map((e) => ({
        status: e.status,
        occurredAt: e.occurredAt.toISOString(),
        label: e.label,
        actorLabel: actorLabelFor(e.actorId, userId, e.actorId !== null && courierActors.has(e.actorId)),
      })),
    };
  }

  async confirmDelivery(userId: string, deliveryId: string, code: string): Promise<Delivery> {
    const { delivery, courier } = await this.requireAssignedCourier(userId, deliveryId);

    if (delivery.status !== 'EN_CAMINO') {
      throw new ConflictError(
        'La entrega no permite confirmacion en su estado actual.',
        'INVALID_DELIVERY_TRANSITION',
      );
    }

    if (delivery.otpFailedAttempts >= this.maxOtpAttempts) {
      throw new RateLimitError('Espera antes de intentar nuevamente.', 'OTP_ATTEMPTS_EXCEEDED');
    }

    const isValid = await this.otpValidator.validateOtp(delivery.orderId, code);
    if (!isValid) {
      const attempts = await this.deliveries.incrementOtpAttempts(delivery.id);
      if (attempts >= this.maxOtpAttempts) {
        throw new RateLimitError('Espera antes de intentar nuevamente.', 'OTP_ATTEMPTS_EXCEEDED');
      }
      throw new AppError(400, 'INVALID_OTP', 'El codigo es invalido o expiro.');
    }

    return this.deliveries.confirmDelivered({
      deliveryId: delivery.id,
      courierId: courier.id,
      actorUserId: userId,
    });
  }

  async abandonDelivery(
    userId: string,
    deliveryId: string,
    reason: AbandonmentReason,
    notes?: string,
  ): Promise<{ accepted: boolean; message: string }> {
    const { delivery, courier } = await this.requireAssignedCourier(userId, deliveryId);

    if (delivery.status !== 'ASIGNADO') {
      throw new ConflictError(
        'Solo se puede abandonar una entrega antes del recojo.',
        'INVALID_DELIVERY_TRANSITION',
      );
    }

    await this.deliveries.abandonBeforePickup({
      deliveryId: delivery.id,
      courierId: courier.id,
      actorUserId: userId,
      reason,
      notes,
    });

    return {
      accepted: true,
      message: 'La entrega volvera a buscar repartidor.',
    };
  }

  async reportIncident(
    userId: string,
    deliveryId: string,
    type: IncidentType,
    description: string,
    evidenceUrls?: string[],
  ) {
    const { delivery, courier } = await this.requireAssignedCourier(userId, deliveryId);

    if (delivery.status !== 'RECOGIDO' && delivery.status !== 'EN_CAMINO') {
      throw new ConflictError(
        'Solo se puede suspender por incidencia despues del recojo.',
        'INVALID_DELIVERY_TRANSITION',
      );
    }

    return this.deliveries.suspendForIncident({
      deliveryId: delivery.id,
      courierId: courier.id,
      actorUserId: userId,
      type,
      description,
      evidenceUrls,
    });
  }
}
