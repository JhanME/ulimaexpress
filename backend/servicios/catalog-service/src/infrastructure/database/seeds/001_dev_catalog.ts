import { Knex } from 'knex';

/** Datos de desarrollo reproducibles (idempotentes: onConflict ignore). */
export async function seed(knex: Knex): Promise<void> {
  const central = {
    label: 'Cafeteria Central',
    building: 'Edificio F',
    latitude: -12.08473,
    longitude: -76.97141,
  };
  const norte = {
    label: 'Cafeteria Pabellon N',
    building: 'Pabellon N',
    latitude: -12.08362,
    longitude: -76.9706,
  };

  await knex('cafeterias')
    .insert([
      {
        id: 'caf-central',
        name: 'Cafeteria Central',
        location: JSON.stringify(central),
        building: central.building,
        opens_at: '00:00',
        closes_at: '00:00', // 24 h en desarrollo para que las demos funcionen a cualquier hora
        status: 'HABILITADA',
        manager_user_id: 'usr-staff-001',
      },
      {
        id: 'caf-norte',
        name: 'Cafeteria Pabellon N',
        location: JSON.stringify(norte),
        building: norte.building,
        opens_at: '07:00',
        closes_at: '20:00',
        status: 'HABILITADA',
        manager_user_id: null,
      },
    ])
    .onConflict('id')
    .ignore();

  await knex('categories')
    .insert([
      { id: 'cat-central-bebidas', cafeteria_id: 'caf-central', name: 'Bebidas', sort_order: 1 },
      {
        id: 'cat-central-sandwiches',
        cafeteria_id: 'caf-central',
        name: 'Sandwiches',
        sort_order: 2,
      },
      { id: 'cat-norte-postres', cafeteria_id: 'caf-norte', name: 'Postres', sort_order: 1 },
    ])
    .onConflict('id')
    .ignore();

  await knex('products')
    .insert([
      {
        id: 'prd-cafe-americano',
        cafeteria_id: 'caf-central',
        category_id: 'cat-central-bebidas',
        name: 'Cafe americano',
        description: 'Cafe pasado de 12 oz.',
        price_cents: 450,
      },
      {
        id: 'prd-jugo-naranja',
        cafeteria_id: 'caf-central',
        category_id: 'cat-central-bebidas',
        name: 'Jugo de naranja',
        description: 'Jugo natural de 16 oz.',
        price_cents: 600,
      },
      {
        id: 'prd-triple',
        cafeteria_id: 'caf-central',
        category_id: 'cat-central-sandwiches',
        name: 'Sandwich triple',
        description: 'Pollo, palta y tomate.',
        price_cents: 850,
      },
      {
        id: 'prd-empanada-agotada',
        cafeteria_id: 'caf-central',
        category_id: 'cat-central-sandwiches',
        name: 'Empanada de carne',
        description: 'Horneada.',
        price_cents: 550,
        availability: 'NO_DISPONIBLE',
      },
      {
        id: 'prd-alfajor',
        cafeteria_id: 'caf-norte',
        category_id: 'cat-norte-postres',
        name: 'Alfajor de maicena',
        description: 'Relleno de manjar blanco.',
        price_cents: 300,
      },
    ])
    .onConflict('id')
    .ignore();
}
