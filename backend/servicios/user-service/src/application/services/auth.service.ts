import crypto from 'crypto';
import {
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
} from '@ulexpress/shared';
import { isInstitutionalEmail, UserRole } from '../../domain/entities/user.entity';
import {
  AuditRepository,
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

export class AuthService {
  constructor(
    private readonly users: UserRepository,
    private readonly sessions: SessionRepository,
    private readonly verificationTokens: VerificationTokenRepository,
    private readonly audit: AuditRepository,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenProvider,
    private readonly mailSender: MailSender,
  ) {}

  async register(input: {
    fullName: string;
    email: string;
    password: string;
  }): Promise<{ userId: string; status: string }> {
    const email = input.email.trim().toLowerCase();
    if (!isInstitutionalEmail(email)) {
      throw new ValidationError(
        'Debes usar un correo institucional (@ulima.edu.pe o @aloe.ulima.edu.pe).',
      );
    }

    const existing = await this.users.findByEmail(email);
    if (existing) {
      throw new ConflictError(
        'El correo institucional ya se encuentra registrado.',
        'EMAIL_ALREADY_REGISTERED',
      );
    }

    const passwordHash = await this.hasher.hash(input.password);
    const userId = `usr-${crypto.randomUUID()}`;
    const user = await this.users.create({
      id: userId,
      fullName: input.fullName.trim(),
      email,
      passwordHash,
      roles: ['STUDENT'],
      status: 'PENDIENTE_VERIFICACION',
    });

    const rawCode = String(crypto.randomInt(100000, 999999));
    const tokenHash = crypto.createHash('sha256').update(rawCode).digest('hex');
    await this.verificationTokens.create({
      id: crypto.randomUUID(),
      userId: user.id,
      tokenHash,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });

    await this.mailSender.sendVerificationEmail(user.email, rawCode);
    await this.audit.record({
      actorId: user.id,
      targetUserId: user.id,
      action: 'USER_REGISTERED',
    });

    return { userId: user.id, status: user.status };
  }

  async verifyEmail(code: string): Promise<{ verified: boolean }> {
    const tokenHash = crypto.createHash('sha256').update(code.trim()).digest('hex');
    const token = await this.verificationTokens.findValidByTokenHash(tokenHash);
    if (!token) {
      throw new ValidationError('El codigo de verificacion es invalido o expiro.');
    }

    await this.verificationTokens.markUsedAndActivateUser(token.id, token.userId);
    await this.audit.record({
      actorId: token.userId,
      targetUserId: token.userId,
      action: 'EMAIL_VERIFIED',
    });

    return { verified: true };
  }

  async login(input: { email: string; password: string }): Promise<LoginResult> {
    const email = input.email.trim().toLowerCase();
    const user = await this.users.findByEmail(email);
    if (!user) {
      throw new UnauthorizedError('Credenciales invalidas.');
    }

    const validPassword = await this.hasher.verify(input.password, user.passwordHash);
    if (!validPassword) {
      throw new UnauthorizedError('Credenciales invalidas.');
    }

    if (user.status === 'DESHABILITADO') {
      throw new ForbiddenError('Tu cuenta se encuentra deshabilitada.', 'ACCOUNT_DISABLED');
    }

    if (user.status !== 'ACTIVO') {
      throw new ForbiddenError(
        'Debes verificar tu correo institucional antes de ingresar.',
        'ACCOUNT_NOT_VERIFIED',
      );
    }

    const jti = crypto.randomUUID();
    const expiresIn = this.tokens.getExpiresInSeconds();
    const expiresAt = new Date(Date.now() + expiresIn * 1000);

    await this.sessions.create({
      id: crypto.randomUUID(),
      jti,
      userId: user.id,
      expiresAt,
    });

    const accessToken = this.tokens.signAccessToken({
      userId: user.id,
      jti,
      roles: user.roles,
      fullName: user.fullName,
    });

    await this.audit.record({
      actorId: user.id,
      targetUserId: user.id,
      action: 'USER_LOGIN',
    });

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
    await this.audit.record({
      actorId: userId,
      targetUserId: userId,
      action: 'USER_LOGOUT',
    });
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
}
