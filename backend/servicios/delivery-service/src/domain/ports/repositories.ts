import { SearchPolicy } from '../search-policy';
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
} from '../entities/delivery.entity';

export interface CourierRepository {
  findByUserId(userId: string): Promise<CourierProfile | null>;
  findOrCreateByUserId(userId: string, fullName: string): Promise<CourierProfile>;
  updateAvailability(
    courierId: string,
    availability: AvailabilityStatus,
    locationConsent: boolean,
  ): Promise<CourierProfile>;
  saveLocation(courierId: string, location: GeoPoint): Promise<void>;
  getLatestLocation(courierId: string): Promise<GeoPoint | null>;
}

export interface AcceptOfferResult {
  delivery: Delivery;
  /** true cuando se reprodujo el resultado de una Idempotency-Key ya utilizada. */
  replayed: boolean;
}

export interface OfferRepository {
  /**
   * Bandeja del repartidor. PENDING = vigentes (no vencidas, sin asignar y no rechazadas por él);
   * ACCEPTED = aceptadas por él; REJECTED = rechazadas por él; EXPIRED / INVALIDATED = historial.
   */
  listForCourier(courierId: string, status: OfferStatus): Promise<DeliveryOffer[]>;
  acceptOfferAtomically(params: {
    offerId: string;
    courierId: string;
    actorUserId: string;
    idempotencyKey?: string;
  }): Promise<AcceptOfferResult>;
  /** Rechazo por repartidor (idempotente). La oferta sigue vigente para los demás. */
  rejectOffer(offerId: string, courierId: string, actorUserId: string): Promise<void>;
  /**
   * Marca EXPIRED las ofertas PENDING vencidas y, por cada entrega que siga BUSCANDO_REPARTIDOR
   * sin otra oferta vigente, abre la ronda siguiente o, agotadas las rondas, la pasa a
   * SIN_REPARTIDOR (RF4.3, RF4.10). Todo en una transacción; solo lo ejecuta el dueño del lease.
   */
  expireOverdue(now: Date): Promise<ExpirySweepResult>;
}

export interface ExpirySweepResult {
  expired: string[];
  roundsOpened: Array<{ deliveryId: string; offerId: string; roundNumber: number; radiusMeters: number }>;
  exhausted: Array<{ deliveryId: string; orderId: string; rounds: number }>;
}

export interface DeliveryRepository {
  findById(deliveryId: string): Promise<Delivery | null>;
  listEvents(deliveryId: string): Promise<DeliveryEvent[]>;
  transitionStatus(params: {
    deliveryId: string;
    courierId: string;
    actorUserId: string;
    expectedFrom: Delivery['status'];
    toStatus: Delivery['status'];
    eventLabel: string;
  }): Promise<Delivery>;
  incrementOtpAttempts(deliveryId: string): Promise<number>;
  confirmDelivered(params: {
    deliveryId: string;
    courierId: string;
    actorUserId: string;
  }): Promise<Delivery>;
  abandonBeforePickup(params: {
    deliveryId: string;
    courierId: string;
    actorUserId: string;
    reason: AbandonmentReason;
    notes?: string;
  }): Promise<void>;
  suspendForIncident(params: {
    deliveryId: string;
    courierId: string;
    actorUserId: string;
    type: IncidentType;
    description: string;
    evidenceUrls?: string[];
  }): Promise<{
    incidentId: string;
    deliveryId: string;
    deliveryStatus: Delivery['status'];
    createdAt: Date;
  }>;
}

export interface DeliveryRequest {
  orderId: string;
  buyerId: string;
  pickup: Place;
  dropoff: Place;
  distanceMeters: number;
  estimatedMinutes: number;
  compensationCents: number;
}

/** RF3.8 / RF4.x: crea la entrega y su oferta a partir de order.ready_for_delivery (idempotente). */
export interface DeliveryRequestRepository {
  createFromOrderEvent(
    eventId: string,
    request: DeliveryRequest,
    policy: SearchPolicy,
  ): Promise<{ created: boolean; deliveryId?: string; offerId?: string }>;
}

/** Sincroniza la habilitación del repartidor desde user.courier_role_updated (idempotente). */
export interface CourierRoleSyncRepository {
  applyCourierRoleUpdate(
    eventId: string,
    userId: string,
    courierEnabled: boolean,
  ): Promise<boolean>;
}

export interface OrderOtpValidatorPort {
  validateOtp(orderId: string, code: string): Promise<boolean>;
}
