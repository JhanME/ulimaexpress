import { UserRole } from '../entities/user.entity';

export interface PasswordHasher {
  hash(plainText: string): Promise<string>;
  verify(plainText: string, storedHash: string): Promise<boolean>;
}

export interface TokenProvider {
  signAccessToken(payload: {
    userId: string;
    jti: string;
    roles: UserRole[];
    fullName: string;
  }): string;
  getExpiresInSeconds(): number;
}

/**
 * Puerto de salida de correo. Solo transporta códigos de un solo uso: nunca el JWT.
 * Una implementación lanza error si el envío falla (el servicio responde 503 MAIL_DELIVERY_FAILED).
 */
export interface MailSender {
  sendVerificationEmail(to: string, code: string, ttlMinutes: number): Promise<void>;
  sendPasswordResetEmail(to: string, code: string, ttlMinutes: number): Promise<void>;
}
