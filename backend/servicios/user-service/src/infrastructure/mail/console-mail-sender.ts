import { Logger } from '@ulexpress/shared';
import { MailSender } from '../../domain/ports/security';

/**
 * [SOLO DESARROLLO] Escribe el código en el log en lugar de enviarlo. Solo se crea con
 * MAIL_TRANSPORT=console y NODE_ENV=development (config/env.ts lo exige): nunca por defecto,
 * nunca en producción ni junto a SMTP.
 */
export class ConsoleMailSender implements MailSender {
  constructor(private readonly logger: Logger) {}

  async sendVerificationEmail(_to: string, code: string, ttlMinutes: number): Promise<void> {
    // "code" está en la lista de redacción del logger, por eso va en el texto del mensaje.
    this.logger.warn(`DEV ONLY: codigo de verificacion ${code} (vence en ${ttlMinutes} min)`);
  }

  async sendPasswordResetEmail(_to: string, code: string, ttlMinutes: number): Promise<void> {
    this.logger.warn(`DEV ONLY: codigo de recuperacion ${code} (vence en ${ttlMinutes} min)`);
  }
}

/** Sin transporte configurado: todo envío falla y el endpoint responde 503 MAIL_DELIVERY_FAILED. */
export class DisabledMailSender implements MailSender {
  constructor(private readonly logger: Logger) {}

  async sendVerificationEmail(): Promise<void> {
    this.fail();
  }

  async sendPasswordResetEmail(): Promise<void> {
    this.fail();
  }

  private fail(): never {
    this.logger.error('Auth email not sent: MAIL_TRANSPORT is disabled (configure SMTP_*)');
    throw new Error('MAIL_TRANSPORT_DISABLED');
  }
}
