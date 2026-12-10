/**
 * RF4.3 / T-REP-07: política de búsqueda por rondas. Los parámetros vienen de la configuración del
 * módulo; cada ronda guarda el radio con el que empezó (delivery_offers.radius_meters), así un cambio
 * de configuración solo afecta a las rondas nuevas.
 */
export interface SearchPolicy {
  /** Rondas como máximo; al vencer la última sin aceptación la entrega pasa a SIN_REPARTIDOR. */
  maxRounds: number;
  initialRadiusMeters: number;
  radiusStepMeters: number;
  /** Tope del radio, por muchas rondas que queden. */
  maxRadiusMeters: number;
  /** Plazo de cada ronda (el plazo normal de las ofertas). */
  offerTtlMinutes: number;
  /** Antigüedad máxima de la ubicación del repartidor para considerarla vigente. */
  locationMaxAgeSeconds: number;
}

export const DEFAULT_SEARCH_POLICY: SearchPolicy = {
  maxRounds: 3,
  initialRadiusMeters: 500,
  radiusStepMeters: 500,
  maxRadiusMeters: 1500,
  offerTtlMinutes: 30,
  locationMaxAgeSeconds: 900,
};

export function radiusForRound(policy: SearchPolicy, round: number): number {
  return Math.min(
    policy.initialRadiusMeters + (round - 1) * policy.radiusStepMeters,
    policy.maxRadiusMeters,
  );
}

export interface LatLng {
  latitude: number;
  longitude: number;
}

/** Distancia en metros (haversine). */
export function distanceMeters(a: LatLng, b: LatLng): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

export interface CourierCandidate {
  enabled: boolean;
  availability: string;
  locationConsent: boolean;
  activeDeliveryId: string | null;
  location: (LatLng & { capturedAt: Date }) | null;
}

export type IneligibleReason =
  | 'NOT_ENABLED'
  | 'NOT_AVAILABLE'
  | 'NO_LOCATION_CONSENT'
  | 'HAS_ACTIVE_DELIVERY'
  | 'NO_CURRENT_LOCATION'
  | 'OUT_OF_RADIUS';

/**
 * RF4.3: solo repartidores DISPONIBLE, sin otra entrega activa y con ubicación vigente dentro del
 * radio de la ronda. `radiusMeters` null = oferta anterior a las rondas (sin límite de radio).
 */
export function ineligibilityReason(
  c: CourierCandidate,
  offer: { pickup: LatLng; radiusMeters: number | null },
  policy: SearchPolicy,
  now: Date,
): IneligibleReason | null {
  if (!c.enabled) return 'NOT_ENABLED';
  if (c.availability !== 'DISPONIBLE') return 'NOT_AVAILABLE';
  if (!c.locationConsent) return 'NO_LOCATION_CONSENT';
  if (c.activeDeliveryId) return 'HAS_ACTIVE_DELIVERY';
  const fresh =
    c.location !== null &&
    now.getTime() - c.location.capturedAt.getTime() <= policy.locationMaxAgeSeconds * 1000;
  if (!fresh) return 'NO_CURRENT_LOCATION';
  if (offer.radiusMeters !== null && distanceMeters(c.location!, offer.pickup) > offer.radiusMeters) {
    return 'OUT_OF_RADIUS';
  }
  return null;
}
