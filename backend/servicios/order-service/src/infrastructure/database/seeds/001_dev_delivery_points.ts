import { Knex } from 'knex';

/** Puntos de entrega autorizados del campus (datos de desarrollo, idempotentes). */
export async function seed(knex: Knex): Promise<void> {
  await knex('delivery_points')
    .insert([
      {
        id: 'pt-pabellon-v',
        label: 'Pabellon V',
        building: 'Pabellon V',
        latitude: -12.08591,
        longitude: -76.97031,
      },
      {
        id: 'pt-biblioteca',
        label: 'Biblioteca central',
        building: 'Biblioteca',
        latitude: -12.08455,
        longitude: -76.97252,
      },
      {
        id: 'pt-pabellon-n',
        label: 'Pabellon N',
        building: 'Pabellon N',
        latitude: -12.08362,
        longitude: -76.9706,
      },
    ])
    .onConflict('id')
    .ignore();
}
