import crypto from 'crypto';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  RateLimitError,
  ServiceUnavailableError,
  UnauthorizedError,
} from '@ulexpress/shared';
import {
  CodePurpose,
  isInstitutionalEmail,
  normalizeEmail,
  User,
  UserRole,
  VerificationToken,
} from '../../domain/entities/user.entity';
import {
  AuditRepository,
  RateLimitRepository,
  SessionRepository,
  UserRepository,
  VerificationTokenRepository,
} from '../../domain/ports/repositories';
import { MailSender, PasswordHasher, TokenProvider } from '../../domain/ports/security';

export interface LoginResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  user: {
    id: string;
    fullName: string;
    email: string;
    roles: UserRole[];
    courierEnabled: boolean;
  };
}

/** Límites del flujo de autenticación (RF1.2, RF1.3, RF1.11). */
export interface AuthPolicy {
  codeTtlMinutes: number;
  codeMaxAttempts: number;
  /** Espera mínima entre dos envíos de código al mismo correo. */
  sendCooldownSeconds: number;
  /** Envíos de verificación por correo y hora: el del registro + 3 reenvíos. */
  maxVerificationSendsPerHour: number;
  maxResetSendsPerHour: number;
  loginWindowMinutes: number;
  loginMaxFailuresPerEmail: number;
  /** Más alto que por correo: muchos estudiantes comparten la IP pública de la universidad. */
  loginMaxFailuresPerIp: number;
}

export const DEFAULT_AUTH_POLICY: AuthPolicy = {
  codeTtlMinutes: 15,
  codeMaxAttempts: 5,
  sendCooldownSeconds: 60,
  maxVerificationSendsPerHour: 4,
  maxResetSendsPerHour: 3,
  loginWindowMinutes: 15,
  loginMaxFailuresPerEmail: 5,
  loginMaxFailuresPerIp: 20,
};

export const GENERIC_RESEND_MESSAGE =
  'Si la cuenta existe y está pendiente de verificación, enviamos un nuevo código.';
export const GENERIC_FORGOT_MESSAGE = 'Si la cuenta existe, se enviaron instrucciones.';

const SCOPES = {
  verificationSend: 'verification_send',
  resetSend: 'password_reset_send',
  loginFailEmail: 'login_fail_email',
  loginFailIp: 'login_fail_ip',
} as const;

const HOUR_SECONDS = 3600;

const invalidInstitutionalEmail = () =>
  new AppError(
    400,
    'INVALID_INSTITUTIONAL_EMAIL',
    'Debes usar un correo institucional (@ulima.edu.pe, @aloe.ulima.edu.pe o @upch.pe).',
  );
const invalidCode = () => new AppError(400, 'INVALID_CODE', 'El código es incorrecto.');
const codeExpired = () =>
  new AppError(400, 'CODE_EXPIRED', 'El código ya no es válido. Solicita uno nuevo.');
const codeAttemptsExceeded = () =>
  new AppError(
    400,
    'CODE_ATTEMPTS_EXCEEDED',
    'Superaste el número de intentos para este código. Solicita uno nuevo.',
  );
const mailDeliveryFailed = () =>
  new ServiceUnavailableError(
    'No pudimos enviar el correo. Intenta solicitar un nuevo código en unos minutos.',
    'MAIL_DELIVERY_FAILED',
  );

export class AuthService {
  private readonly policy: AuthPolicy;
  private dummyHash: Promise<string> | null = null;

  constructor(
    private readonly users: UserRepository,
    private readonly sessions: SessionRepository,
    private readonly verificationTokens: VerificationTokenRepository,
    private readonly audit: AuditRepository,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenProvider,
    private readonly mailSender: MailSender,
    private readonly rateLimits: RateLimitRepository,
    private readonly options: { codeSecret: string; policy?: Partial<AuthPolicy> },
  ) {
    this.policy = { ...DEFAULT_AUTH_POLICY, ...options.policy };
  }

  // ---------------------------------------------------------------- registro y verificación

  async register(input: {
    fullName: string;
    email: string;
    password: string;
  }): Promise<{ userId: string; status: string }> {
    const email = this.requireInstitutional(input.email);

    if (await this.users.findByEmail(email)) {
      throw new ConflictError(
        'El correo institucional ya se encuentra registrado.',
        'EMAIL_ALREADY_REGISTERED',
      );
    }

    const passwordHash = await this.hasher.hash(input.password);
    let user: User;
    try {
      // Registro público: solo la capacidad base de comprador. COURIER, CAFETERIA_STAFF y ADMIN
      // se conceden por los flujos administrativos, nunca por el dominio del correo.
      user = await this.users.create({
        id: `usr-${crypto.randomUUID()}`,
        fullName: input.fullName.trim(),
        email,
        passwordHash,
        roles: ['STUDENT'],
        status: 'PENDIENTE_VERIFICACION',
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError(
          'El correo institucional ya se encuentra registrado.',
          'EMAIL_ALREADY_REGISTERED',
        );
      }
      throw err;
    }

    await this.audit.record({ actorId: user.id, targetUserId: user.id, action: 'USER_REGISTERED' });
    await this.rateLimits.record(SCOPES.verificationSend, this.key(email));
    // Si el correo falla la cuenta queda PENDIENTE_VERIFICACION y puede pedir otro código.
    await this.issueAndSend(user, 'EMAIL_VERIFICATION');

    return { userId: user.id, status: user.status };
  }

  async verifyEmail(input: { email: string; code: string }): Promise<{ verified: boolean }> {
    const user = await this.users.findByEmail(normalizeEmail(input.email));
    // Nunca se busca una cuenta solo por el código: correo + propósito + código vigente.
    if (!user) throw invalidCode();
    if (user.status === 'ACTIVO') {
      throw new ConflictError('El correo ya fue verificado.', 'EMAIL_ALREADY_VERIFIED');
    }
    if (user.status !== 'PENDIENTE_VERIFICACION') throw invalidCode();

    const token = await this.checkCode(user, 'EMAIL_VERIFICATION', input.code);
    if (!(await this.verificationTokens.consumeEmailVerification(token.id, user.id))) {
      throw codeExpired();
    }
    await this.audit.record({ actorId: user.id, targetUserId: user.id, action: 'EMAIL_VERIFIED' });
    return { verified: true };
  }

  async resendVerification(rawEmail: string): Promise<{ message: string }> {
    const email = this.requireInstitutional(rawEmail);
    // El límite se aplica por correo exista o no la cuenta: el 429 no revela si está registrada.
    await this.enforceSendLimit(
      SCOPES.verificationSend,
      email,
      this.policy.maxVerificationSendsPerHour,
      'VERIFICATION_RESEND_RATE_LIMITED',
    );
    const user = await this.users.findByEmail(email);
    if (user && user.status === 'PENDIENTE_VERIFICACION') {
      await this.issueAndSend(user, 'EMAIL_VERIFICATION');
      await this.audit.record({
        actorId: user.id,
        targetUserId: user.id,
        action: 'VERIFICATION_CODE_RESENT',
      });
    }
    return { message: GENERIC_RESEND_MESSAGE };
  }

  // ---------------------------------------------------------------- recuperación de contraseña

  async forgotPassword(rawEmail: string): Promise<{ message: string }> {
    const email = this.requireInstitutional(rawEmail);
    await this.enforceSendLimit(
      SCOPES.resetSend,
      email,
      this.policy.maxResetSendsPerHour,
      'PASSWORD_RESET_RATE_LIMITED',
    );
    const user = await this.users.findByEmail(email);
    if (user && user.status === 'ACTIVO') {
      await this.issueAndSend(user, 'PASSWORD_RESET');
      await this.audit.record({
        actorId: user.id,
        targetUserId: user.id,
        action: 'PASSWORD_RESET_REQUESTED',
      });
    }
    return { message: GENERIC_FORGOT_MESSAGE };
  }

  async resetPassword(input: {
    email: string;
    code: string;
    newPassword: string;
  }): Promise<{ passwordReset: boolean }> {
    const email = normalizeEmail(input.email);
    const user = await this.users.findByEmail(email);
    if (!user || user.status !== 'ACTIVO') throw invalidCode();

    const token = await this.checkCode(user, 'PASSWORD_RESET', input.code);
    const newHash = await this.hasher.hash(input.newPassword);
    const result = await this.verificationTokens.consumePasswordReset(token.id, user.id, newHash);
    if (!result) throw codeExpired();

    await this.rateLimits.clear(SCOPES.loginFailEmail, this.key(email));
    await this.audit.record({
      actorId: user.id,
      targetUserId: user.id,
      action: 'PASSWORD_RESET',
      metadata: { revokedSessions: result.revokedSessions },
    });
    return { passwordReset: true };
  }

  // ---------------------------------------------------------------- login y sesiones

  async login(
    input: { email: string; password: string },
    context: { ip?: string } = {},
  ): Promise<LoginResult> {
    const email = normalizeEmail(input.email);
    const emailKey = this.key(email);
    const ipKey = context.ip ? this.key(`ip:${context.ip}`) : null;

    await this.enforceLoginLimit(
      SCOPES.loginFailEmail,
      emailKey,
      this.policy.loginMaxFailuresPerEmail,
    );
    if (ipKey) {
      await this.enforceLoginLimit(SCOPES.loginFailIp, ipKey, this.policy.loginMaxFailuresPerIp);
    }

    const user = await this.users.findByEmail(email);
    // Con correo inexistente se verifica igual contra un hash ficticio: mismo tiempo de respuesta.
    const validPassword = await this.hasher.verify(
      input.password,
      user ? user.passwordHash : await this.getDummyHash(),
    );

    if (!user || !validPassword) {
      await this.rateLimits.record(SCOPES.loginFailEmail, emailKey);
      if (ipKey) await this.rateLimits.record(SCOPES.loginFailIp, ipKey);
      await this.audit.record({
        actorId: null,
        targetUserId: user?.id ?? null,
        action: 'LOGIN_FAILED',
      });
      throw new UnauthorizedError('Correo o contraseña incorrectos.', 'INVALID_CREDENTIALS');
    }

    // Solo con la contraseña correcta se revela el estado de la cuenta.
    if (user.status === 'DESHABILITADO') {
      throw new ForbiddenError('Tu cuenta se encuentra deshabilitada.', 'ACCOUNT_DISABLED');
    }
    if (user.status !== 'ACTIVO') {
      throw new ForbiddenError(
        'Debes verificar tu correo institucional antes de ingresar.',
        'ACCOUNT_NOT_VERIFIED',
      );
    }

    await this.rateLimits.clear(SCOPES.loginFailEmail, emailKey);

    const jti = crypto.randomUUID();
    const expiresIn = this.tokens.getExpiresInSeconds();
    await this.sessions.create({
      id: crypto.randomUUID(),
      jti,
      userId: user.id,
      expiresAt: new Date(Date.now() + expiresIn * 1000),
    });

    const accessToken = this.tokens.signAccessToken({
      userId: user.id,
      jti,
      roles: user.roles,
      fullName: user.fullName,
    });

    await this.audit.record({ actorId: user.id, targetUserId: user.id, action: 'USER_LOGIN' });

    return {
      accessToken,
      tokenType: 'Bearer',
      expiresIn,
      user: {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        roles: user.roles,
        courierEnabled: user.roles.includes('COURIER'),
      },
    };
  }

  async logout(jti: string, userId: string): Promise<void> {
    await this.sessions.revokeByJti(jti, userId, userId);
    await this.audit.record({ actorId: userId, targetUserId: userId, action: 'USER_LOGOUT' });
  }

  async revokeAllSessions(
    targetUserId: string,
    actorId: string,
  ): Promise<{ revokedCount: number }> {
    const revokedCount = await this.sessions.revokeAllForUser(targetUserId, actorId);
    await this.audit.record({
      actorId,
      targetUserId,
      action: 'SESSIONS_REVOKED_ALL',
      metadata: { revokedCount },
    });
    return { revokedCount };
  }

  async isSessionRevoked(jti: string): Promise<boolean> {
    const session = await this.sessions.findByJti(jti);
    if (!session) return true;
    if (session.revokedAt !== null) return true;
    if (session.expiresAt.getTime() <= Date.now()) return true;
    return false;
  }

  /** Borra eventos de límite antiguos (las ventanas más largas son de 1 h). */
  async purgeRateLimitEvents(olderThanHours = 24): Promise<number> {
    return this.rateLimits.purgeOlderThan(
      new Date(Date.now() - olderThanHours * HOUR_SECONDS * 1000),
    );
  }

  // ---------------------------------------------------------------- internos

  private requireInstitutional(rawEmail: string): string {
    if (!isInstitutionalEmail(rawEmail)) throw invalidInstitutionalEmail();
    return normalizeEmail(rawEmail);
  }

  /** HMAC: ni el código ni el correo/IP se guardan en claro. */
  private hmac(value: string): string {
    return crypto.createHmac('sha256', this.options.codeSecret).update(value).digest('hex');
  }

  private key(value: string): string {
    return this.hmac(`rate:${value}`);
  }

  private codeHash(userId: string, purpose: CodePurpose, code: string): string {
    return this.hmac(`code:${purpose}:${userId}:${code}`);
  }

  private async issueAndSend(user: User, purpose: CodePurpose): Promise<void> {
    const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
    await this.verificationTokens.issue({
      id: crypto.randomUUID(),
      userId: user.id,
      purpose,
      tokenHash: this.codeHash(user.id, purpose, code),
      maxAttempts: this.policy.codeMaxAttempts,
      expiresAt: new Date(Date.now() + this.policy.codeTtlMinutes * 60_000),
    });
    try {
      if (purpose === 'EMAIL_VERIFICATION') {
        await this.mailSender.sendVerificationEmail(user.email, code, this.policy.codeTtlMinutes);
      } else {
        await this.mailSender.sendPasswordResetEmail(user.email, code, this.policy.codeTtlMinutes);
      }
    } catch {
      await this.audit.record({
        actorId: null,
        targetUserId: user.id,
        action: 'MAIL_DELIVERY_FAILED',
        metadata: { purpose },
      });
      throw mailDeliveryFailed();
    }
  }

  private async checkCode(
    user: User,
    purpose: CodePurpose,
    code: string,
  ): Promise<VerificationToken> {
    const token = await this.verificationTokens.findLatest(user.id, purpose);
    if (!token || token.usedAt || token.expiresAt.getTime() <= Date.now()) throw codeExpired();

    const expected = Buffer.from(token.tokenHash, 'hex');
    const actual = Buffer.from(this.codeHash(user.id, purpose, code.trim()), 'hex');
    if (expected.length === actual.length && crypto.timingSafeEqual(expected, actual)) {
      return token;
    }

    const attempts = await this.verificationTokens.registerFailedAttempt(token.id);
    if (attempts === null) throw codeExpired();
    await this.audit.record({
      actorId: null,
      targetUserId: user.id,
      action: 'CODE_ATTEMPT_FAILED',
      metadata: { purpose, attempts },
    });
    if (attempts >= token.maxAttempts) throw codeAttemptsExceeded();
    throw invalidCode();
  }

  private async enforceSendLimit(
    scope: string,
    email: string,
    maxPerHour: number,
    errorCode: string,
  ): Promise<void> {
    const key = this.key(email);
    const events = await this.rateLimits.recent(
      scope,
      key,
      new Date(Date.now() - HOUR_SECONDS * 1000),
    );
    const now = Date.now();
    let retryAfter = 0;
    if (events[0]) {
      retryAfter = Math.max(
        retryAfter,
        this.policy.sendCooldownSeconds - (now - events[0].getTime()) / 1000,
      );
    }
    if (events.length >= maxPerHour) {
      const freesAt = (events[maxPerHour - 1]?.getTime() ?? now) + HOUR_SECONDS * 1000;
      retryAfter = Math.max(retryAfter, (freesAt - now) / 1000);
    }
    if (retryAfter > 0) {
      throw new RateLimitError(
        'Espera antes de solicitar otro código.',
        errorCode,
        Math.ceil(retryAfter),
      );
    }
    await this.rateLimits.record(scope, key);
  }

  private async enforceLoginLimit(scope: string, key: string, max: number): Promise<void> {
    const windowMs = this.policy.loginWindowMinutes * 60_000;
    const events = await this.rateLimits.recent(scope, key, new Date(Date.now() - windowMs));
    if (events.length < max) return;
    const freesAt = (events[max - 1]?.getTime() ?? Date.now()) + windowMs;
    throw new RateLimitError(
      'Demasiados intentos fallidos. Intenta nuevamente más tarde.',
      'LOGIN_RATE_LIMITED',
      Math.ceil(Math.max(1, (freesAt - Date.now()) / 1000)),
    );
  }

  private getDummyHash(): Promise<string> {
    this.dummyHash ??= this.hasher.hash(crypto.randomUUID());
    return this.dummyHash;
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}
