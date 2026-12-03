import {
  CodePurpose,
  AccountStatus,
  AuditLogInput,
  CourierRoleRequest,
  CourierRoleRequestStatus,
  User,
  UserRole,
  UserSession,
  VerificationToken,
} from '../entities/user.entity';

export interface UserRepository {
  findByEmail(email: string): Promise<User | null>;
  findById(id: string): Promise<User | null>;
  create(user: Omit<User, 'createdAt' | 'updatedAt'>): Promise<User>;
  updateProfile(id: string, fullName: string): Promise<User | null>;
  updateRoles(id: string, roles: UserRole[], actorId: string): Promise<User | null>;
  updateStatus(
    id: string,
    status: AccountStatus,
    actorId: string,
    reason?: string,
  ): Promise<User | null>;
  createCourierRoleRequest(userId: string): Promise<{ id: string; status: string }>;
  findPendingCourierRoleRequest(userId: string): Promise<CourierRoleRequest | null>;
  listCourierRoleRequests(status?: CourierRoleRequestStatus): Promise<CourierRoleRequest[]>;
  setCourierEnabled(id: string, enabled: boolean, actorId: string): Promise<User | null>;
}

export interface SessionRepository {
  create(session: Omit<UserSession, 'createdAt' | 'revokedAt'>): Promise<UserSession>;
  findByJti(jti: string): Promise<UserSession | null>;
  revokeByJti(jti: string, userId: string, actorId: string): Promise<boolean>;
  revokeAllForUser(userId: string, actorId: string): Promise<number>;
}

/** Códigos de un solo uso (verificación de correo y recuperación de contraseña). */
export interface VerificationTokenRepository {
  /** Guarda un código nuevo e invalida, en la misma transacción, los anteriores del mismo propósito. */
  issue(token: {
    id: string;
    userId: string;
    purpose: CodePurpose;
    tokenHash: string;
    maxAttempts: number;
    expiresAt: Date;
  }): Promise<void>;
  /** El código más reciente del propósito (vigente o no). */
  findLatest(userId: string, purpose: CodePurpose): Promise<VerificationToken | null>;
  /**
   * Suma un intento fallido de forma atómica; al llegar a max_attempts invalida el código.
   * Devuelve los intentos acumulados, o null si el código ya no estaba vigente.
   */
  registerFailedAttempt(tokenId: string): Promise<number | null>;
  /** Consume el código (UPDATE condicional) y activa la cuenta. false si otro lo consumió antes. */
  consumeEmailVerification(tokenId: string, userId: string): Promise<boolean>;
  /**
   * Consume el código, cambia la contraseña y revoca todas las sesiones en una transacción.
   * null si el código ya no estaba vigente.
   */
  consumePasswordReset(
    tokenId: string,
    userId: string,
    newPasswordHash: string,
  ): Promise<{ revokedSessions: number } | null>;
}

/** Eventos para limitar intentos por (scope, clave). La clave llega ya hasheada. */
export interface RateLimitRepository {
  /** Instantes de los eventos desde `since`, del más reciente al más antiguo. */
  recent(scope: string, keyHash: string, since: Date): Promise<Date[]>;
  record(scope: string, keyHash: string): Promise<void>;
  clear(scope: string, keyHash: string): Promise<void>;
  purgeOlderThan(date: Date): Promise<number>;
}

export interface AuditRepository {
  record(entry: AuditLogInput): Promise<void>;
}
