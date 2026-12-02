import { Knex } from 'knex';

export async function seed(knex: Knex): Promise<void> {
  await knex('couriers')
    .insert([
      {
        id: 'courier-001',
        user_id: 'usr-courier-001',
        full_name: 'Alex Mocaico',
        enabled: true,
        availability: 'NO_DISPONIBLE',
        location_consent: false,
        active_delivery_id: null,
      },
      {
        id: 'courier-002',
        user_id: 'usr-courier-002',
        full_name: 'Lucia Torres',
        enabled: true,
        availability: 'NO_DISPONIBLE',
        location_consent: false,
        active_delivery_id: null,
      },
    ])
    .onConflict('id')
    .ignore();

  const pickup = {
    label: 'Cafeteria Central',
    building: 'Edificio F',
    latitude: -12.08473,
    longitude: -76.97141,
  };
  const dropoff = {
    label: 'Aula V-305',
    building: 'Pabellon V',
    latitude: -12.08591,
    longitude: -76.97031,
  };

  await knex('deliveries')
    .insert({
      id: 'delivery-001',
      order_id: 'order-2026-001',
      buyer_id: 'usr-buyer-001',
      courier_id: null,
      status: 'BUSCANDO_REPARTIDOR',
      pickup: JSON.stringify(pickup),
      dropoff: JSON.stringify(dropoff),
    })
    .onConflict('id')
    .ignore();

  const futureExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  await knex('delivery_offers')
    .insert({
      id: 'offer-001',
      delivery_id: 'delivery-001',
      order_id: 'order-2026-001',
      courier_id: null,
      pickup: JSON.stringify(pickup),
      dropoff: JSON.stringify(dropoff),
      distance_meters: 620,
      estimated_minutes: 9,
      compensation_cents: 350,
      currency: 'PEN',
      status: 'PENDING',
      expires_at: futureExpiry,
    })
    .onConflict('id')
    .ignore();
}
