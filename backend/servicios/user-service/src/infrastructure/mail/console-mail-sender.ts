import { Logger } from '@ulexpress/shared';
import { MailSender } from '../../domain/ports/security';

/**
 * Adaptador de correo provisional para desarrollo local.
 * No registra el correo ni el código en logs productivos.
 */
export class ConsoleMailSender implements MailSender {
  constructor(private readonly logger: Logger) {}

  async sendVerificationEmail(_to: string, _code: string): Promise<void> {
    this.logger.info('Verification email dispatched via dev mail adapter');
  }
}
