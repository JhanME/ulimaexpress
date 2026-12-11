import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createLogger, signServiceToken } from '@ulexpress/shared';
import { createUserApp } from '../../src/app';
import { AuthService, GENERIC_FORGOT_MESSAGE } from '../../src/application/services/auth.service';
import { UserService } from '../../src/application/services/user.service';
import { loadUserEnv } from '../../src/config/env';
import { MailSender } from '../../src/domain/ports/security';
import { createUserDb } from '../../src/infrastructure/database/knex';
import {
  KnexAuditRepository,
  KnexRateLimitRepository,
  KnexSessionRepository,
  KnexUserRepository,
  KnexVerificationTokenRepository,
} from '../../src/infrastructure/repositories/knex-user.repository';
import { JwtTokenProvider } from '../../src/infrastructure/security/jwt-token-provider';
import { ScryptPasswordHasher } from '../../src/infrastructure/security/scrypt-password-hasher';

/**
 * Integración con PostgreSQL real (base ulexpress_test, esquema_usuarios).
 * Cuenta única con roles[], verificación por correo + código, sesiones revocables, rol COURIER,
 * reenvío, recuperación de contraseña y límites. El SMTP se sustituye por un MailSender que captura.
 */
const SMTP_PASSWORD_FIXTURE = 'smtp-app-password-de-prueba';
process.env.SMTP_PASSWORD = SMTP_PASSWORD_FIXTURE;

describe('user-service PostgreSQL integration', () => {
  const env = loadUserEnv();
  const db = createUserDb(env);
  type Kind = 'verify' | 'reset';
  const sentMails: Array<{ to: string; code: string; kind: Kind }> = [];
  const allCodes = new Set<string>();
  const mail: MailSender = {
    async sendVerificationEmail(to, code) {
      sentMails.push({ to, code, kind: 'verify' });
      allCodes.add(code);
    },
    async sendPasswordResetEmail(to, code) {
      sentMails.push({ to, code, kind: 'reset' });
      allCodes.add(code);
    },
  };
  const lastCode = (to: string, kind: Kind = 'verify'): string => {
    const m = [...sentMails].reverse().find((x) => x.to === to && x.kind === kind);
    if (!m) throw new Error(`sin correo ${kind} para ${to}`);
    return m.code;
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
      new KnexRateLimitRepository(db),
      { codeSecret: env.JWT_SECRET },
    ),
    userService: new UserService(users, audit),
    logger: createLogger('user-it', 'debug'),
  });

  // Todo lo que sale por consola y todas las respuestas se revisan al final (punto 19).
  const logLines: string[] = [];
  const responses: string[] = [];
  const passwordsUsed = new Set(['Demo1234!', 'Admin1234!', 'Incorrecta1!', 'Nueva5678!']);
  const track = (res: request.Response) => {
    responses.push(`${res.status} ${JSON.stringify(res.headers)} ${res.text}`);
    return res;
  };
  const post = async (path: string, body: object, headers: Record<string, string> = {}) =>
    track(await request(app).post(path).set(headers).send(body));

  const login = async (email: string, password: string, ip?: string) =>
    post('/api/v1/auth/login', { email, password }, ip ? { 'X-Forwarded-For': ip } : {});
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  async function registerAndVerify(email: string): Promise<string> {
    const reg = await post('/api/v1/auth/register', {
      fullName: 'Estudiante Prueba',
      email,
      password: 'Demo1234!',
    });
    expect(reg.status).toBe(201);
    const verify = await post('/api/v1/auth/verify', { email, code: lastCode(email) });
    expect(verify.status).toBe(200);
    return reg.body.userId as string;
  }

  beforeAll(async () => {
    await db.migrate.latest();
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logLines.push(args.map(String).join(' '));
      });
    }
  });
  beforeEach(async () => {
    await db.raw(`TRUNCATE outbox_events, audit_logs, courier_role_requests, verification_tokens,
      sessions, auth_rate_limit_events, users CASCADE`);
    await db.seed.run();
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await db.destroy();
  });

  it('enforces schema isolation: user_svc cannot read esquema_reparto', async () => {
    await expect(db.raw('SELECT * FROM esquema_reparto.couriers')).rejects.toThrow();
  });

  it('registro institucional, verificación obligatoria y cuenta única con roles[]', async () => {
    const bad = await post('/api/v1/auth/register', {
      fullName: 'Externo',
      email: 'alguien@gmail.com',
      password: 'Demo1234!',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID_INSTITUTIONAL_EMAIL');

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

    const verified = await post('/api/v1/auth/verify', {
      email: 'nuevo@aloe.ulima.edu.pe',
      code: lastCode('nuevo@aloe.ulima.edu.pe'),
    });
    expect(verified.status).toBe(200);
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
    const { accessToken } = (await login('carlos@aloe.ulima.edu.pe', 'Demo1234!')).body;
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
    const courier = (await login('alex@aloe.ulima.edu.pe', 'Demo1234!')).body;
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
    const fresh = await login('alex@aloe.ulima.edu.pe', 'Demo1234!');
    expect(fresh.body.user.roles).not.toContain('COURIER');
  });

  it('ruta interna solo con token de servicio y con datos mínimos', async () => {
    const svc = signServiceToken(env.JWT_SECRET, 'catalog-service');
    const res = await request(app).get('/internal/v1/users/usr-staff-001').set(bearer(svc));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'usr-staff-001', roles: ['CAFETERIA_STAFF'], status: 'ACTIVO' });
    const user = (await login('carlos@aloe.ulima.edu.pe', 'Demo1234!')).body.accessToken;
    expect(
      (await request(app).get('/internal/v1/users/usr-staff-001').set(bearer(user))).status,
    ).toBe(403);
  });

  it('audit_logs es append-only', async () => {
    await login('carlos@aloe.ulima.edu.pe', 'Demo1234!');
    await expect(db('audit_logs').update({ action: 'X' })).rejects.toThrow(/append-only/);
    await expect(db('audit_logs').del()).rejects.toThrow(/append-only/);
  });

  // ------------------------------------------------------------------ flujo de autenticación

  describe('registro, verificación, reenvío, recuperación y límites', () => {
    const tokenRow = (email: string, purpose = 'EMAIL_VERIFICATION') =>
      db('verification_tokens as t')
        .join('users as u', 'u.id', 't.user_id')
        .where('u.email', email)
        .andWhere('t.purpose', purpose)
        .orderBy('t.created_at', 'desc')
        .first('t.*');
    const register = (email: string, password = 'Demo1234!') =>
      post('/api/v1/auth/register', { fullName: 'Estudiante Prueba', email, password });

    it('1-4. dominios: Gmail y engañosos rechazados; @aloe.ulima.edu.pe y @ulima.edu.pe aceptados', async () => {
      for (const email of [
        'alguien@gmail.com',
        'alguien@outlook.com',
        'usuario@aloe.ulima.edu.pe.evil.com',
        'usuario@ulima.edu.pe.evil.com',
        'usuario@gmail.com@aloe.ulima.edu.pe',
      ]) {
        const res = await register(email);
        expect([res.status, res.body.code]).toEqual([400, 'INVALID_INSTITUTIONAL_EMAIL']);
      }
      expect((await register('  Alumna.Nueva@ALOE.ulima.edu.pe ')).status).toBe(201);
      expect((await register('docente.nuevo@ulima.edu.pe')).status).toBe(201);
      expect((await register('alumno.upch@upch.pe')).status).toBe(201);
      // Normalizado en minúsculas y sin privilegios por dominio.
      const row = await db('users').where({ email: 'alumna.nueva@aloe.ulima.edu.pe' }).first();
      expect(row.status).toBe('PENDIENTE_VERIFICACION');
      const staffDomain = await db('users').where({ email: 'docente.nuevo@ulima.edu.pe' }).first();
      expect(staffDomain.roles).toEqual(['STUDENT']);
    });

    it('5, 6. código correcto verifica; el incorrecto suma intentos y al quinto se invalida', async () => {
      const email = 'intentos@aloe.ulima.edu.pe';
      await register(email);
      const code = lastCode(email);
      const wrong = code === '000000' ? '111111' : '000000';

      const first = await post('/api/v1/auth/verify', { email, code: wrong });
      expect([first.status, first.body.code]).toEqual([400, 'INVALID_CODE']);
      expect((await tokenRow(email)).attempts).toBe(1);
      for (let i = 2; i <= 4; i++) await post('/api/v1/auth/verify', { email, code: wrong });
      const fifth = await post('/api/v1/auth/verify', { email, code: wrong });
      expect([fifth.status, fifth.body.code]).toEqual([400, 'CODE_ATTEMPTS_EXCEEDED']);
      // Agotado: ni el código correcto sirve ya.
      const late = await post('/api/v1/auth/verify', { email, code });
      expect([late.status, late.body.code]).toEqual([400, 'CODE_EXPIRED']);

      // Un código nuevo (reenvío tras el cooldown) sí verifica.
      await db('auth_rate_limit_events').update({
        created_at: db.raw("created_at - interval '2 minutes'"),
      });
      expect((await post('/api/v1/auth/verification/resend', { email })).status).toBe(202);
      const ok = await post('/api/v1/auth/verify', { email, code: lastCode(email) });
      expect([ok.status, ok.body]).toEqual([200, { verified: true }]);
      const again = await post('/api/v1/auth/verify', { email, code: lastCode(email) });
      expect([again.status, again.body.code]).toEqual([409, 'EMAIL_ALREADY_VERIFIED']);
    });

    it('7. código vencido falla', async () => {
      const email = 'vencido@aloe.ulima.edu.pe';
      await register(email);
      await db('verification_tokens').update({ expires_at: db.raw("now() - interval '1 minute'") });
      const res = await post('/api/v1/auth/verify', { email, code: lastCode(email) });
      expect([res.status, res.body.code]).toEqual([400, 'CODE_EXPIRED']);
    });

    it('8. el código de un correo no sirve para otro', async () => {
      await register('uno@aloe.ulima.edu.pe');
      await register('dos@aloe.ulima.edu.pe');
      const res = await post('/api/v1/auth/verify', {
        email: 'dos@aloe.ulima.edu.pe',
        code: lastCode('uno@aloe.ulima.edu.pe'),
      });
      expect(res.status).toBe(400);
      expect((await db('users').where({ email: 'dos@aloe.ulima.edu.pe' }).first()).status).toBe(
        'PENDIENTE_VERIFICACION',
      );
      // Correo inexistente: misma respuesta genérica, sin datos de otras cuentas.
      const ghost = await post('/api/v1/auth/verify', {
        email: 'nadie@aloe.ulima.edu.pe',
        code: lastCode('uno@aloe.ulima.edu.pe'),
      });
      expect([ghost.status, ghost.body.code]).toEqual([400, 'INVALID_CODE']);
    });

    it('9, 20. un código no se reutiliza y dos verificaciones simultáneas lo consumen una sola vez', async () => {
      const email = 'carrera@aloe.ulima.edu.pe';
      await register(email);
      const code = lastCode(email);
      const results = await Promise.all(
        Array.from({ length: 5 }, () => post('/api/v1/auth/verify', { email, code })),
      );
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      for (const r of results.filter((x) => x.status !== 200)) {
        expect(['CODE_EXPIRED', 'EMAIL_ALREADY_VERIFIED']).toContain(r.body.code);
      }
      const used = await db('verification_tokens').whereNotNull('used_at');
      expect(used).toHaveLength(1);
      expect(
        await db('audit_logs').where({ action: 'EMAIL_VERIFIED' }).count<{ count: string }[]>(),
      ).toEqual([{ count: '1' }]);
    });

    it('10, 11. el reenvío invalida el código anterior; cooldown de 60 s y máximo por hora con Retry-After', async () => {
      const email = 'reenvio@aloe.ulima.edu.pe';
      await register(email);
      const oldCode = lastCode(email);

      const tooSoon = await post('/api/v1/auth/verification/resend', { email });
      expect([tooSoon.status, tooSoon.body.code]).toEqual([
        429,
        'VERIFICATION_RESEND_RATE_LIMITED',
      ]);
      expect(Number(tooSoon.headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(tooSoon.headers['retry-after'])).toBeLessThanOrEqual(60);

      const shift = () =>
        db('auth_rate_limit_events').update({
          created_at: db.raw("created_at - interval '61 seconds'"),
        });
      for (let i = 0; i < 3; i++) {
        await shift();
        const r = await post('/api/v1/auth/verification/resend', { email });
        expect(r.status).toBe(202);
      }
      expect(sentMails.filter((m) => m.to === email)).toHaveLength(4);
      await shift();
      const capped = await post('/api/v1/auth/verification/resend', { email });
      expect(capped.status).toBe(429);
      expect(Number(capped.headers['retry-after'])).toBeGreaterThan(60);

      const stale = await post('/api/v1/auth/verify', { email, code: oldCode });
      expect(stale.status).toBe(400);
      expect((await post('/api/v1/auth/verify', { email, code: lastCode(email) })).status).toBe(
        200,
      );
    });

    it('reenvío: respuesta genérica para correo inexistente o ya verificado, sin enviar correo', async () => {
      const before = sentMails.length;
      const ghost = await post('/api/v1/auth/verification/resend', {
        email: 'no.existe@aloe.ulima.edu.pe',
      });
      const verified = await post('/api/v1/auth/verification/resend', {
        email: 'carlos@aloe.ulima.edu.pe',
      });
      expect(ghost.status).toBe(202);
      expect(verified.status).toBe(202);
      expect(verified.body).toEqual(ghost.body);
      expect(sentMails.length).toBe(before);
    });

    it('12-14. login: ACCOUNT_NOT_VERIFIED solo con la contraseña correcta; JWT con sub, jti, iat y exp', async () => {
      const email = 'login@aloe.ulima.edu.pe';
      await register(email);
      const wrongPwd = await login(email, 'Incorrecta1!');
      expect([wrongPwd.status, wrongPwd.body.code]).toEqual([401, 'INVALID_CREDENTIALS']);
      const pending = await login(email, 'Demo1234!');
      expect([pending.status, pending.body.code]).toEqual([403, 'ACCOUNT_NOT_VERIFIED']);
      const ghost = await login('fantasma@aloe.ulima.edu.pe', 'Demo1234!');
      expect([ghost.status, ghost.body]).toMatchObject([401, { code: 'INVALID_CREDENTIALS' }]);
      expect(ghost.body.message).toBe(wrongPwd.body.message);

      await post('/api/v1/auth/verify', { email, code: lastCode(email) });
      const ok = await login(email, 'Demo1234!');
      expect(ok.status).toBe(200);
      // Formato que consume Flutter.
      expect(ok.body).toMatchObject({
        tokenType: 'Bearer',
        expiresIn: 600,
        user: { email, roles: ['STUDENT'], courierEnabled: false },
      });
      const claims = jwt.verify(ok.body.accessToken, env.JWT_SECRET) as jwt.JwtPayload;
      expect(claims.sub).toBe(ok.body.user.id);
      expect(typeof claims.jti).toBe('string');
      expect(claims.exp! - claims.iat!).toBe(600);
      expect(Object.keys(claims).sort()).toEqual(['exp', 'fullName', 'iat', 'jti', 'roles', 'sub']);
      const session = await db('sessions').where({ jti: claims.jti }).first();
      expect(session.user_id).toBe(ok.body.user.id);
      expect(session.revoked_at).toBeNull();
    });

    it('login: 5 fallos por correo en 15 min -> 429 con Retry-After (también con la contraseña correcta)', async () => {
      for (let i = 0; i < 5; i++) {
        expect((await login('carlos@aloe.ulima.edu.pe', 'Incorrecta1!')).status).toBe(401);
      }
      const locked = await login('carlos@aloe.ulima.edu.pe', 'Demo1234!');
      expect([locked.status, locked.body.code]).toEqual([429, 'LOGIN_RATE_LIMITED']);
      expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
      // Otro correo no queda afectado.
      expect((await login('alex@aloe.ulima.edu.pe', 'Demo1234!')).status).toBe(200);
      // Pasada la ventana vuelve a funcionar.
      await db('auth_rate_limit_events').update({
        created_at: db.raw("created_at - interval '16 minutes'"),
      });
      expect((await login('carlos@aloe.ulima.edu.pe', 'Demo1234!')).status).toBe(200);
      expect(await db('audit_logs').where({ action: 'LOGIN_FAILED' })).toHaveLength(5);
    });

    it('login: límite por IP (20 fallos con correos distintos) sin afectar a otra IP', async () => {
      for (let i = 0; i < 20; i++) {
        await login(`spray${i}@aloe.ulima.edu.pe`, 'Incorrecta1!', '203.0.113.7');
      }
      const blocked = await login('carlos@aloe.ulima.edu.pe', 'Demo1234!', '203.0.113.7');
      expect([blocked.status, blocked.body.code]).toEqual([429, 'LOGIN_RATE_LIMITED']);
      expect((await login('carlos@aloe.ulima.edu.pe', 'Demo1234!', '198.51.100.9')).status).toBe(
        200,
      );
      // Las claves de límite no guardan el correo ni la IP en claro.
      const keys = (await db('auth_rate_limit_events').select('key_hash')).map((r) => r.key_hash);
      expect(keys.join(',')).not.toMatch(/203\.0\.113|spray|@/);
    });

    it('15-17. recuperación: respuesta genérica, cambio de contraseña, sesiones revocadas y código de un solo uso', async () => {
      const email = 'carlos@aloe.ulima.edu.pe';
      const session = (await login(email, 'Demo1234!')).body.accessToken as string;

      const ghost = await post('/api/v1/auth/password/forgot', {
        email: 'nadie@aloe.ulima.edu.pe',
      });
      const real = await post('/api/v1/auth/password/forgot', { email });
      expect([ghost.status, real.status]).toEqual([202, 202]);
      expect(ghost.body).toEqual({ message: GENERIC_FORGOT_MESSAGE });
      expect(real.body).toEqual(ghost.body);
      expect(sentMails.filter((m) => m.kind === 'reset').map((m) => m.to)).toEqual([email]);
      const code = lastCode(email, 'reset');

      const weak = await post('/api/v1/auth/password/reset', { email, code, newPassword: 'corta' });
      expect(weak.status).toBe(400);
      const otherUser = await post('/api/v1/auth/password/reset', {
        email: 'alex@aloe.ulima.edu.pe',
        code,
        newPassword: 'Nueva5678!',
      });
      expect(otherUser.status).toBe(400);

      const reset = await post('/api/v1/auth/password/reset', {
        email,
        code,
        newPassword: 'Nueva5678!',
      });
      expect([reset.status, reset.body]).toEqual([200, { passwordReset: true }]);
      expect((await request(app).get('/api/v1/users/me').set(bearer(session))).status).toBe(401);
      expect((await login(email, 'Demo1234!')).status).toBe(401);
      expect((await login(email, 'Nueva5678!')).status).toBe(200);

      const reuse = await post('/api/v1/auth/password/reset', {
        email,
        code,
        newPassword: 'Otra9999!',
      });
      expect([reuse.status, reuse.body.code]).toEqual([400, 'CODE_EXPIRED']);
      const log = await db('audit_logs').where({ action: 'PASSWORD_RESET' }).first();
      expect(log.metadata).toEqual({ revokedSessions: 1 });
    });

    it('recuperación: cooldown con Retry-After también para correos inexistentes (no revela cuentas)', async () => {
      await post('/api/v1/auth/password/forgot', { email: 'nadie@aloe.ulima.edu.pe' });
      const r = await post('/api/v1/auth/password/forgot', { email: 'nadie@aloe.ulima.edu.pe' });
      expect([r.status, r.body.code]).toEqual([429, 'PASSWORD_RESET_RATE_LIMITED']);
      expect(r.headers['retry-after']).toBeDefined();
    });

    it('los códigos se guardan solo como hash', async () => {
      await register('hash@aloe.ulima.edu.pe');
      const row = await tokenRow('hash@aloe.ulima.edu.pe');
      expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(row)).not.toContain(lastCode('hash@aloe.ulima.edu.pe'));
    });
  });

  // 18, 19: SMTP simulado (MailSender de captura) y ninguna respuesta ni log con secretos.
  // Va al final del archivo: Jest ejecuta las pruebas de un archivo en orden.
  it('18, 19. ninguna respuesta ni log contiene códigos, contraseñas ni SMTP_PASSWORD', () => {
    expect(allCodes.size).toBeGreaterThan(5);
    const haystackResponses = responses.join('\n');
    const haystackLogs = logLines.join('\n');
    for (const code of allCodes) {
      // Límites no hexadecimales: un trace-id (UUID) no puede contener 6 dígitos aislados.
      const isolated = new RegExp(`(?<![0-9a-f])${code}(?![0-9a-f])`);
      expect(haystackResponses).not.toMatch(isolated);
      expect(haystackLogs).not.toMatch(isolated);
    }
    for (const pwd of [...passwordsUsed, SMTP_PASSWORD_FIXTURE]) {
      expect(haystackResponses).not.toContain(pwd);
      expect(haystackLogs).not.toContain(pwd);
    }
  });
});
