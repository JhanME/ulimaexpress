import {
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

export interface VerificationTokenRepository {
  create(token: Omit<VerificationToken, 'createdAt' | 'usedAt'>): Promise<void>;
  findValidByTokenHash(tokenHash: string): Promise<VerificationToken | null>;
  markUsedAndActivateUser(tokenId: string, userId: string): Promise<void>;
}

export interface AuditRepository {
  record(entry: AuditLogInput): Promise<void>;
}
