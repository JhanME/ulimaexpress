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

export interface MailSender {
  sendVerificationEmail(to: string, code: string): Promise<void>;
}
