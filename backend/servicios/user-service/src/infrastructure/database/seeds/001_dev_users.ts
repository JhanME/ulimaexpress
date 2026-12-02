import { Knex } from 'knex';
import { ScryptPasswordHasher } from '../../security/scrypt-password-hasher';

export async function seed(knex: Knex): Promise<void> {
  const hasher = new ScryptPasswordHasher();
  const demoPasswordHash = await hasher.hash('Demo1234!');
  const adminPasswordHash = await hasher.hash('Admin1234!');

  const users = [
    {
      id: 'usr-courier-001',
      full_name: 'Alex Mocaico',
      email: 'alex@aloe.ulima.edu.pe',
      password_hash: demoPasswordHash,
      roles: JSON.stringify(['STUDENT', 'COURIER']),
      status: 'ACTIVO',
    },
    {
      id: 'usr-courier-002',
      full_name: 'Lucia Torres',
      email: 'lucia@aloe.ulima.edu.pe',
      password_hash: demoPasswordHash,
      roles: JSON.stringify(['STUDENT', 'COURIER']),
      status: 'ACTIVO',
    },
    {
      id: 'usr-buyer-001',
      full_name: 'Carlos Ramirez',
      email: 'carlos@aloe.ulima.edu.pe',
      password_hash: demoPasswordHash,
      roles: JSON.stringify(['STUDENT']),
      status: 'ACTIVO',
    },
    {
      // Estudiante sin rol COURIER: usado por el smoke test de solicitud/aprobación (RF1.9)
      id: 'usr-student-002',
      full_name: 'Diana Quispe',
      email: 'estudiante@aloe.ulima.edu.pe',
      password_hash: demoPasswordHash,
      roles: JSON.stringify(['STUDENT']),
      status: 'ACTIVO',
    },
    {
      // Encargado de la Cafeteria Central (catalog-service: caf-central)
      id: 'usr-staff-001',
      full_name: 'Rosa Huaman',
      email: 'encargado@ulima.edu.pe',
      password_hash: demoPasswordHash,
      roles: JSON.stringify(['CAFETERIA_STAFF']),
      status: 'ACTIVO',
    },
    {
      id: 'usr-admin-001',
      full_name: 'Admin UL Express',
      email: 'admin@ulima.edu.pe',
      password_hash: adminPasswordHash,
      roles: JSON.stringify(['ADMIN']),
      status: 'ACTIVO',
    },
  ];

  // [SOLO DESARROLLO] merge(['email']): si la cuenta de demo ya existe, solo se alinea su correo con
  // este seed (contraseña, roles y estado no se tocan).
  for (const user of users) {
    await knex('users').insert(user).onConflict('id').merge(['email']);
  }
}
