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
  listForCourier(courierId: string, status?: OfferStatus): Promise<DeliveryOffer[]>;
  acceptOfferAtomically(params: {
    offerId: string;
    courierId: string;
    actorUserId: string;
    idempotencyKey?: string;
  }): Promise<AcceptOfferResult>;
  rejectOffer(offerId: string, courierId: string): Promise<void>;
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
    offerTtlMinutes: number,
  ): Promise<{ created: boolean; deliveryId?: string; offerId?: string }>;
}

export interface OrderOtpValidatorPort {
  validateOtp(orderId: string, code: string): Promise<boolean>;
}
