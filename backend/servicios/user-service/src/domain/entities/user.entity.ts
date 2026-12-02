export type UserRole = 'STUDENT' | 'COURIER' | 'CAFETERIA_STAFF' | 'SUPPORT' | 'ADMIN';

export type AccountStatus = 'REGISTRADO' | 'PENDIENTE_VERIFICACION' | 'ACTIVO' | 'DESHABILITADO';

export interface User {
  id: string;
  fullName: string;
  email: string;
  passwordHash: string;
  roles: UserRole[];
  status: AccountStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserSession {
  id: string;
  jti: string;
  userId: string;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface VerificationToken {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

export type CourierRoleRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';

export interface CourierRoleRequest {
  id: string;
  userId: string;
  status: CourierRoleRequestStatus;
  createdAt: Date;
  resolvedAt: Date | null;
}

export interface AuditLogInput {
  actorId: string | null;
  targetUserId: string | null;
  action: string;
  metadata?: Record<string, unknown>;
}

const INSTITUTIONAL_DOMAINS = ['@ulima.edu.pe', '@aloe.ulima.edu.pe'];

export function isInstitutionalEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  return INSTITUTIONAL_DOMAINS.some((domain) => normalized.endsWith(domain));
}
