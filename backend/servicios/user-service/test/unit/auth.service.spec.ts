import request from 'supertest';
import { createLogger } from '@ulexpress/shared';
import { AuthService } from '../../src/application/services/auth.service';
import { UserService } from '../../src/application/services/user.service';
import { createUserApp } from '../../src/app';
import {
  AccountStatus,
  CourierRoleRequest,
  User,
  UserRole,
  UserSession,
  VerificationToken,
} from '../../src/domain/entities/user.entity';
import {
  AuditRepository,
  SessionRepository,
  UserRepository,
  VerificationTokenRepository,
} from '../../src/domain/ports/repositories';
import { MailSender } from '../../src/domain/ports/security';
import { JwtTokenProvider } from '../../src/infrastructure/security/jwt-token-provider';
import { ScryptPasswordHasher } from '../../src/infrastructure/security/scrypt-password-hasher';

describe('AuthService & user-service HTTP', () => {
  const usersMap = new Map<string, User>();
  const sessionsMap = new Map<string, UserSession>();
  const tokensMap = new Map<string, VerificationToken>();
  const courierRequests = new Map<string, CourierRoleRequest>();
  let lastMailCode = '';

  const userRepo: UserRepository = {
    async findByEmail(email) {
      return [...usersMap.values()].find((u) => u.email === email) ?? null;
    },
    async findById(id) {
      return usersMap.get(id) ?? null;
    },
    async create(u) {
      const created: User = { ...u, createdAt: new Date(), updatedAt: new Date() };
      usersMap.set(created.id, created);
      return created;
    },
    async updateProfile(id, fullName) {
      const u = usersMap.get(id);
      if (!u) return null;
      u.fullName = fullName;
      return u;
    },
    async updateRoles(id, roles: UserRole[]) {
      const u = usersMap.get(id);
      if (!u) return null;
      u.roles = roles;
      return u;
    },
    async updateStatus(id, status: AccountStatus) {
      const u = usersMap.get(id);
      if (!u) return null;
      u.status = status;
      return u;
    },
    async createCourierRoleRequest(userId) {
      const id = `crr-${courierRequests.size + 1}`;
      courierRequests.set(id, {
        id,
        userId,
        status: 'PENDING',
        createdAt: new Date(),
        resolvedAt: null,
      });
      return { id, status: 'PENDING' };
    },
    async findPendingCourierRoleRequest(userId) {
      return (
        [...courierRequests.values()].find((r) => r.userId === userId && r.status === 'PENDING') ??
        null
      );
    },
    async listCourierRoleRequests(status) {
      return [...courierRequests.values()].filter((r) => !status || r.status === status);
    },
    async setCourierEnabled(id, enabled) {
      const u = usersMap.get(id);
      if (!u) return null;
      u.roles = enabled
        ? Array.from(new Set<UserRole>([...u.roles, 'COURIER']))
        : u.roles.filter((r) => r !== 'COURIER');
      return u;
    },
  };

  const sessionRepo: SessionRepository = {
    async create(s) {
      const created: UserSession = { ...s, revokedAt: null, createdAt: new Date() };
      sessionsMap.set(created.jti, created);
      return created;
    },
    async findByJti(jti) {
      return sessionsMap.get(jti) ?? null;
    },
    async revokeByJti(jti, userId) {
      const s = sessionsMap.get(jti);
      if (!s || s.userId !== userId) return false;
      s.revokedAt = new Date();
      return true;
    },
    async revokeAllForUser(userId) {
      let count = 0;
      for (const s of sessionsMap.values()) {
        if (s.userId === userId && !s.revokedAt) {
          s.revokedAt = new Date();
          count++;
        }
      }
      return count;
    },
  };

  const tokenRepo: VerificationTokenRepository = {
    async create(t) {
      tokensMap.set(t.tokenHash, { ...t, usedAt: null, createdAt: new Date() });
    },
    async findValidByTokenHash(hash) {
      const t = tokensMap.get(hash);
      if (!t || t.usedAt || t.expiresAt.getTime() <= Date.now()) return null;
      return t;
    },
    async markUsedAndActivateUser(tokenId, userId) {
      for (const t of tokensMap.values()) {
        if (t.id === tokenId) t.usedAt = new Date();
      }
      const u = usersMap.get(userId);
      if (u) u.status = 'ACTIVO';
    },
  };

  const auditRepo: AuditRepository = {
    async record() {},
  };

  const mailSender: MailSender = {
    async sendVerificationEmail(_to, code) {
      lastMailCode = code;
    },
  };

  const jwtSecret = 'test-secret-key-with-at-least-32-chars';
  const authService = new AuthService(
    userRepo,
    sessionRepo,
    tokenRepo,
    auditRepo,
    new ScryptPasswordHasher(),
    new JwtTokenProvider(jwtSecret, 3600),
    mailSender,
  );
  const userService = new UserService(userRepo, auditRepo);
  const app = createUserApp({
    jwtSecret,
    authService,
    userService,
    logger: createLogger('user-service-test', 'error'),
  });

  beforeEach(() => {
    usersMap.clear();
    sessionsMap.clear();
    tokensMap.clear();
    courierRequests.clear();
    lastMailCode = '';
  });

  it('rejects non-institutional email on register', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ fullName: 'Juan Perez', email: 'juan@gmail.com', password: 'Password123!' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('registers, verifies email, logs in, reads profile, and revokes session on logout', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      fullName: 'Alex Mocaico',
      email: 'alex@aloe.ulima.edu.pe',
      password: 'Password123!',
    });
    expect(reg.status).toBe(201);
    expect(lastMailCode).toMatch(/^[0-9]{6}$/);

    // Cannot login before verification
    const unverifiedLogin = await request(app).post('/api/auth/login').send({
      email: 'alex@aloe.ulima.edu.pe',
      password: 'Password123!',
    });
    expect(unverifiedLogin.status).toBe(403);

    const verify = await request(app).post('/api/v1/auth/verify').send({ code: lastMailCode });
    expect(verify.status).toBe(200);

    const login = await request(app).post('/api/auth/login').send({
      email: 'alex@aloe.ulima.edu.pe',
      password: 'Password123!',
    });
    expect(login.status).toBe(200);
    expect(login.body.accessToken).toBeDefined();

    const token = login.body.accessToken as string;
    const me = await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${token}`);
    expect(me.status).toBe(200);
    expect(me.body.email).toBe('alex@aloe.ulima.edu.pe');

    const logout = await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${token}`);
    expect(logout.status).toBe(204);

    // Revoked token must be rejected
    const meAfterLogout = await request(app)
      .get('/api/v1/users/me')
      .set('Authorization', `Bearer ${token}`);
    expect(meAfterLogout.status).toBe(401);
  });

  it('keeps single student account and enables COURIER role without removing STUDENT (RF1.9)', async () => {
    await request(app).post('/api/v1/auth/register').send({
      fullName: 'Lucia Torres',
      email: 'lucia@aloe.ulima.edu.pe',
      password: 'Password123!',
    });
    await request(app).post('/api/v1/auth/verify').send({ code: lastMailCode });

    const login = await request(app).post('/api/v1/auth/login').send({
      email: 'lucia@aloe.ulima.edu.pe',
      password: 'Password123!',
    });
    expect(login.status).toBe(200);
    expect(login.body.user.roles).toEqual(['STUDENT']);
    expect(login.body.user.courierEnabled).toBe(false);

    const userId = login.body.user.id as string;
    const token = login.body.accessToken as string;

    const reqRes = await request(app)
      .post('/api/v1/users/me/courier-role-request')
      .set('Authorization', `Bearer ${token}`);
    expect(reqRes.status).toBe(202);

    // Reenviar la solicitud no crea duplicados (idempotente)
    const reqAgain = await request(app)
      .post('/api/v1/users/me/courier-role-request')
      .set('Authorization', `Bearer ${token}`);
    expect(reqAgain.status).toBe(202);
    expect(reqAgain.body.requestId).toBe(reqRes.body.requestId);
    expect(courierRequests.size).toBe(1);

    const updated = await userService.setCourierEnabled(userId, true, 'usr-admin-001');
    expect(updated.roles).toEqual(['STUDENT', 'COURIER']);
    expect(updated.courierEnabled).toBe(true);

    // Una vez habilitado, una nueva solicitud se rechaza con 409
    const afterEnabled = await request(app)
      .post('/api/v1/users/me/courier-role-request')
      .set('Authorization', `Bearer ${token}`);
    expect(afterEnabled.status).toBe(409);
    expect(afterEnabled.body.code).toBe('COURIER_ALREADY_ENABLED');

    // Cuenta única: no se puede registrar otra cuenta con el mismo correo
    const duplicate = await request(app).post('/api/v1/auth/register').send({
      fullName: 'Lucia Torres',
      email: 'LUCIA@aloe.ulima.edu.pe',
      password: 'Password123!',
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('EMAIL_ALREADY_REGISTERED');
  });
});
