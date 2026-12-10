import {
  CourierCandidate,
  DEFAULT_SEARCH_POLICY,
  distanceMeters,
  ineligibilityReason,
  radiusForRound,
} from '../../src/domain/search-policy';

describe('política de búsqueda por rondas (RF4.3, T-REP-07)', () => {
  const policy = { ...DEFAULT_SEARCH_POLICY, initialRadiusMeters: 500, radiusStepMeters: 500, maxRadiusMeters: 1200 };
  const pickup = { latitude: -12.08473, longitude: -76.97141 };
  const now = new Date('2026-12-10T18:00:00Z');
  const ok: CourierCandidate = {
    enabled: true,
    availability: 'DISPONIBLE',
    locationConsent: true,
    activeDeliveryId: null,
    location: { ...pickup, capturedAt: new Date(now.getTime() - 60_000) },
  };

  it('amplía el radio por ronda sin pasar el máximo configurado', () => {
    expect([1, 2, 3, 4].map((n) => radiusForRound(policy, n))).toEqual([500, 1000, 1200, 1200]);
  });

  it('distancia haversine razonable (~700 m por 0,0063° de latitud)', () => {
    const d = distanceMeters(pickup, { latitude: pickup.latitude + 0.0063, longitude: pickup.longitude });
    expect(d).toBeGreaterThan(690);
    expect(d).toBeLessThan(710);
  });

  it('solo elegibles: DISPONIBLE, con consentimiento, sin entrega activa y ubicación vigente en el radio', () => {
    const offer = { pickup, radiusMeters: 500 };
    expect(ineligibilityReason(ok, offer, policy, now)).toBeNull();
    expect(ineligibilityReason({ ...ok, enabled: false }, offer, policy, now)).toBe('NOT_ENABLED');
    expect(ineligibilityReason({ ...ok, availability: 'OCUPADO' }, offer, policy, now)).toBe('NOT_AVAILABLE');
    expect(ineligibilityReason({ ...ok, locationConsent: false }, offer, policy, now)).toBe('NO_LOCATION_CONSENT');
    expect(ineligibilityReason({ ...ok, activeDeliveryId: 'd-1' }, offer, policy, now)).toBe('HAS_ACTIVE_DELIVERY');
    expect(ineligibilityReason({ ...ok, location: null }, offer, policy, now)).toBe('NO_CURRENT_LOCATION');
    const stale = { ...ok, location: { ...pickup, capturedAt: new Date(now.getTime() - (policy.locationMaxAgeSeconds + 1) * 1000) } };
    expect(ineligibilityReason(stale, offer, policy, now)).toBe('NO_CURRENT_LOCATION');
    const far = { ...ok, location: { latitude: pickup.latitude + 0.0063, longitude: pickup.longitude, capturedAt: ok.location!.capturedAt } };
    expect(ineligibilityReason(far, offer, policy, now)).toBe('OUT_OF_RADIUS');
    expect(ineligibilityReason(far, { pickup, radiusMeters: 1000 }, policy, now)).toBeNull();
    // Oferta anterior a las rondas (sin radio): solo exige las demás condiciones.
    expect(ineligibilityReason(far, { pickup, radiusMeters: null }, policy, now)).toBeNull();
  });
});
