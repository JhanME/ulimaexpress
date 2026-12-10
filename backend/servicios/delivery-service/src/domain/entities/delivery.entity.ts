export type AvailabilityStatus = 'DISPONIBLE' | 'NO_DISPONIBLE' | 'OCUPADO';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'INVALIDATED';

export type DeliveryStatus =
  | 'BUSCANDO_REPARTIDOR'
  | 'ASIGNADO'
  | 'RECOGIDO'
  | 'EN_CAMINO'
  | 'ENTREGADO'
  | 'SIN_REPARTIDOR'
  | 'EN_INCIDENCIA'
  | 'CANCELADO';

export type AbandonmentReason = 'EMERGENCY' | 'VEHICLE_ISSUE' | 'PERSONAL' | 'OTHER';

export type IncidentType =
  'ACCIDENT' | 'ORDER_DAMAGED' | 'CUSTOMER_UNAVAILABLE' | 'SECURITY' | 'OTHER';

export interface Place {
  label: string;
  building: string;
  latitude: number;
  longitude: number;
}

export interface GeoPoint {
  latitude: number;
  longitude: number;
  accuracyMeters?: number;
  capturedAt: string;
}

export interface CourierProfile {
  id: string;
  userId: string;
  fullName: string;
  enabled: boolean;
  availability: AvailabilityStatus;
  locationConsent: boolean;
  activeDeliveryId: string | null;
  updatedAt: Date;
}

export interface DeliveryOffer {
  id: string;
  deliveryId: string;
  orderId: string;
  courierId: string | null;
  pickup: Place;
  dropoff: Place;
  distanceMeters: number;
  estimatedMinutes: number;
  compensationCents: number;
  currency: 'PEN';
  status: OfferStatus;
  expiresAt: Date;
  /** RF4.3: ronda de búsqueda (1, 2, …) y radio con el que empezó (null = oferta previa). */
  roundNumber: number;
  radiusMeters: number | null;
}

export interface Delivery {
  id: string;
  orderId: string;
  buyerId: string;
  courierId: string | null;
  status: DeliveryStatus;
  pickup: Place;
  dropoff: Place;
  assignedAt: Date | null;
  estimatedArrivalAt: Date | null;
  otpFailedAttempts: number;
  updatedAt: Date;
}

export interface DeliveryEvent {
  status: DeliveryStatus;
  occurredAt: Date;
  label: string;
  actorId: string | null;
}

export const ACTIVE_DELIVERY_STATUSES: ReadonlySet<DeliveryStatus> = new Set([
  'ASIGNADO',
  'RECOGIDO',
  'EN_CAMINO',
]);

export function centsToAmount(cents: number): number {
  return Number((cents / 100).toFixed(2));
}
