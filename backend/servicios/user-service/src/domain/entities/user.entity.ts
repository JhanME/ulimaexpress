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

/** Para qué sirve un código de un solo uso enviado por correo. */
export type CodePurpose = 'EMAIL_VERIFICATION' | 'PASSWORD_RESET';

export interface VerificationToken {
  id: string;
  userId: string;
  purpose: CodePurpose;
  /** HMAC del código (nunca el código en claro). */
  tokenHash: string;
  /** Intentos fallidos con este código; al llegar a maxAttempts el código se invalida. */
  attempts: number;
  maxAttempts: number;
  expiresAt: Date;
  /** consumedAt: se rellena al usarlo, al reemplazarlo por otro o al agotar los intentos. */
  usedAt: Date | null;
  /** Momento del envío (cada envío crea un código nuevo, así que equivale a lastSentAt). */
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

const INSTITUTIONAL_DOMAINS = new Set(['ulima.edu.pe', 'aloe.ulima.edu.pe', 'upch.pe']);

/** trim + lowercase: forma canónica con la que se guarda y se compara un correo. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * true solo si el correo tiene exactamente una "@", una parte local no vacía y un dominio que es
 * EXACTAMENTE ulima.edu.pe, aloe.ulima.edu.pe o upch.pe. Rechaza, entre otros:
 * usuario@ulima.edu.pe.evil.com, usuario@gmail.com@aloe.ulima.edu.pe, usuario@sub.ulima.edu.pe.
 * El dominio no concede privilegios: solo habilita el registro como comprador.
 */
export function isInstitutionalEmail(email: string): boolean {
  const normalized = normalizeEmail(email);
  const parts = normalized.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || !domain || /\s/.test(normalized)) return false;
  return INSTITUTIONAL_DOMAINS.has(domain);
}
