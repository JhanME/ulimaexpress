import request from 'supertest';
import { createLogger, signServiceToken } from '@ulexpress/shared';
import { createUserApp } from '../../src/app';
import { AuthService } from '../../src/application/services/auth.service';
import { UserService } from '../../src/application/services/user.service';
import { loadUserEnv } from '../../src/config/env';
import { MailSender } from '../../src/domain/ports/security';
import { createUserDb } from '../../src/infrastructure/database/knex';
import {
  KnexAuditRepository,
  KnexSessionRepository,
  KnexUserRepository,
  KnexVerificationTokenRepository,
} from '../../src/infrastructure/repositories/knex-user.repository';
import { JwtTokenProvider } from '../../src/infrastructure/security/jwt-token-provider';
import { ScryptPasswordHasher } from '../../src/infrastructure/security/scrypt-password-hasher';

/**
 * Integración con PostgreSQL real (base ulexpress_test, esquema_usuarios).
 * Cuenta única con roles[], verificación, sesiones revocables y rol COURIER.
 */
describe('user-service PostgreSQL integration', () => {
  const env = loadUserEnv();
  const db = createUserDb(env);
  const sentCodes = new Map<string, string>();
  const mail: MailSender = {
    async sendVerificationEmail(to, code) {
      sentCodes.set(to, code);
    },
  };
  const users = new KnexUserRepository(db);
  const audit = new KnexAuditRepository(db);
  const app = createUserApp({
    jwtSecret: env.JWT_SECRET,
    authService: new AuthService(
      users,
      new KnexSessionRepository(db),
      new KnexVerificationTokenRepository(db),
      audit,
      new ScryptPasswordHasher(),
      new JwtTokenProvider(env.JWT_SECRET, 600),
      mail,
    ),
    userService: new UserService(users, audit),
    logger: createLogger('user-it', 'error'),
  });

  const login = async (email: string, password: string) =>
    request(app).post('/api/v1/auth/login').send({ email, password });
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  async function registerAndVerify(email: string): Promise<string> {
    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({ fullName: 'Estudiante Prueba', email, password: 'Demo1234!' });
    expect(reg.status).toBe(201);
    const verify = await request(app)
      .post('/api/v1/auth/verify')
      .send({ code: sentCodes.get(email) });
    expect(verify.status).toBe(200);
    return reg.body.userId as string;
  }

  beforeAll(async () => {
    await db.migrate.latest();
  });
  beforeEach(async () => {
    await db.raw(`TRUNCATE outbox_events, audit_logs, courier_role_requests, verification_tokens,
      sessions, users CASCADE`);
    await db.seed.run();
    sentCodes.clear();
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('enforces schema isolation: user_svc cannot read esquema_reparto', async () => {
    await expect(db.raw('SELECT * FROM esquema_reparto.couriers')).rejects.toThrow();
  });

  it('registro institucional, verificación obligatoria y cuenta única con roles[]', async () => {
    const bad = await request(app)
      .post('/api/v1/auth/register')
      .send({ fullName: 'Externo', email: 'alguien@gmail.com', password: 'Demo1234!' });
    expect(bad.status).toBe(400);

    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({ fullName: 'Nuevo Alumno', email: 'nuevo@aloe.ulima.edu.pe', password: 'Demo1234!' });
    expect(reg.status).toBe(201);
    const dup = await request(app)
      .post('/api/v1/auth/register')
      .send({ fullName: 'Otro', email: 'NUEVO@aloe.ulima.edu.pe', password: 'Demo1234!' });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('EMAIL_ALREADY_REGISTERED');

    const early = await login('nuevo@aloe.ulima.edu.pe', 'Demo1234!');
    expect(early.status).toBe(403);
    expect(early.body.code).toBe('ACCOUNT_NOT_VERIFIED');

    await request(app)
      .post('/api/v1/auth/verify')
      .send({ code: sentCodes.get('nuevo@aloe.ulima.edu.pe') })
      .expect(200);
    const ok = await login('nuevo@aloe.ulima.edu.pe', 'Demo1234!');
    expect(ok.status).toBe(200);
    expect(ok.body.user).toMatchObject({ roles: ['STUDENT'], courierEnabled: false });
    expect((await login('nuevo@aloe.ulima.edu.pe', 'Incorrecta1!')).status).toBe(401);

    const me = await request(app).get('/api/v1/users/me').set(bearer(ok.body.accessToken));
    expect(me.status).toBe(200);
    expect(Array.isArray(me.body.roles)).toBe(true);
    // Alias temporal /api
    expect((await request(app).get('/api/users/me').set(bearer(ok.body.accessToken))).status).toBe(
      200,
    );
  });

  it('logout revoca la sesión (jti): el mismo token recibe 401', async () => {
    const { accessToken } = (await login('comprador@aloe.ulima.edu.pe', 'Demo1234!')).body;
    await request(app).post('/api/v1/auth/logout').set(bearer(accessToken)).expect(204);
    const after = await request(app).get('/api/v1/users/me').set(bearer(accessToken));
    expect(after.status).toBe(401);
  });

  it('solicitud de rol COURIER: idempotente, aprobación por ADMIN y JWT renovado por login', async () => {
    const userId = await registerAndVerify('futuro.repartidor@aloe.ulima.edu.pe');
    const student = (await login('futuro.repartidor@aloe.ulima.edu.pe', 'Demo1234!')).body
      .accessToken as string;
    const admin = (await login('admin@ulima.edu.pe', 'Admin1234!')).body.accessToken as string;

    const r1 = await request(app)
      .post('/api/v1/users/me/courier-role-request')
      .set(bearer(student));
    const r2 = await request(app)
      .post('/api/v1/users/me/courier-role-request')
      .set(bearer(student));
    expect(r1.status).toBe(202);
    expect(r2.body.requestId).toBe(r1.body.requestId);
    expect(
      await db('courier_role_requests').where({ user_id: userId, status: 'PENDING' }),
    ).toHaveLength(1);

    const forbidden = await request(app)
      .get('/api/v1/users/courier-role-requests')
      .set(bearer(student));
    expect(forbidden.status).toBe(403);
    const pending = await request(app)
      .get('/api/v1/users/courier-role-requests?status=PENDING')
      .set(bearer(admin));
    expect(pending.body.items.map((i: { userId: string }) => i.userId)).toContain(userId);

    const approve = await request(app)
      .patch(`/api/v1/users/${userId}/courier-role`)
      .set(bearer(admin))
      .send({ enabled: true });
    expect(approve.status).toBe(200);
    expect(approve.body).toMatchObject({ courierEnabled: true });
    expect(approve.body.roles).toEqual(expect.arrayContaining(['STUDENT', 'COURIER']));
    expect(
      (await db('courier_role_requests').where({ id: r1.body.requestId }).first()).status,
    ).toBe('APPROVED');
    const events = await db('outbox_events').where({ event_type: 'user.courier_role_updated' });
    expect(events).toHaveLength(1);

    // El JWT anterior NO trae COURIER: hay que volver a iniciar sesión (documentado).
    const oldMe = await request(app).get('/api/v1/users/me').set(bearer(student));
    expect(oldMe.status).toBe(200);
    const relog = await login('futuro.repartidor@aloe.ulima.edu.pe', 'Demo1234!');
    expect(relog.body.user.roles).toContain('COURIER');
    const again = await request(app)
      .post('/api/v1/users/me/courier-role-request')
      .set(bearer(relog.body.accessToken));
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('COURIER_ALREADY_ENABLED');
  });

  it('quitar COURIER revoca las sesiones activas (el token con el rol deja de servir)', async () => {
    const courier = (await login('repartidor@aloe.ulima.edu.pe', 'Demo1234!')).body;
    expect(courier.user.roles).toContain('COURIER');
    const admin = (await login('admin@ulima.edu.pe', 'Admin1234!')).body.accessToken as string;

    const revoke = await request(app)
      .patch(`/api/v1/users/${courier.user.id}/courier-role`)
      .set(bearer(admin))
      .send({ enabled: false });
    expect(revoke.status).toBe(200);
    expect(revoke.body.courierEnabled).toBe(false);

    const stale = await request(app).get('/api/v1/users/me').set(bearer(courier.accessToken));
    expect(stale.status).toBe(401);
    const log = await db('audit_logs')
      .where({ action: 'COURIER_ROLE_UPDATED', target_user_id: courier.user.id })
      .first();
    expect(JSON.parse(JSON.stringify(log.metadata)).revokedSessions).toBeGreaterThanOrEqual(1);
    const fresh = await login('repartidor@aloe.ulima.edu.pe', 'Demo1234!');
    expect(fresh.body.user.roles).not.toContain('COURIER');
  });

  it('ruta interna solo con token de servicio y con datos mínimos', async () => {
    const svc = signServiceToken(env.JWT_SECRET, 'catalog-service');
    const res = await request(app).get('/internal/v1/users/usr-staff-001').set(bearer(svc));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'usr-staff-001', roles: ['CAFETERIA_STAFF'], status: 'ACTIVO' });
    const user = (await login('comprador@aloe.ulima.edu.pe', 'Demo1234!')).body.accessToken;
    expect(
      (await request(app).get('/internal/v1/users/usr-staff-001').set(bearer(user))).status,
    ).toBe(403);
  });

  it('audit_logs es append-only', async () => {
    await login('comprador@aloe.ulima.edu.pe', 'Demo1234!');
    await expect(db('audit_logs').update({ action: 'X' })).rejects.toThrow(/append-only/);
    await expect(db('audit_logs').del()).rejects.toThrow(/append-only/);
  });
});
