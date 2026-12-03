import nodemailer, { Transporter } from 'nodemailer';
import { Logger } from '@ulexpress/shared';
import { MailSender } from '../../domain/ports/security';
import { MailContent, passwordResetEmail, verificationEmail } from './templates';

export interface SmtpConfig {
  host: string;
  port: number;
  /** true = TLS implícito (465); false = STARTTLS obligatorio (587). */
  secure: boolean;
  user: string;
  password: string;
  from: string;
}

/**
 * Envío real por SMTP (p. ej. Gmail con contraseña de aplicación).
 * Nunca registra el destinatario, el código ni las credenciales: solo el resultado.
 */
export class SmtpMailSenderAdapter implements MailSender {
  private readonly transporter: Transporter;

  constructor(
    private readonly config: SmtpConfig,
    private readonly logger: Logger,
    transporter?: Transporter,
  ) {
    this.transporter =
      transporter ??
      nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        requireTLS: !config.secure,
        auth: { user: config.user, pass: config.password },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
      });
  }

  sendVerificationEmail(to: string, code: string, ttlMinutes: number): Promise<void> {
    return this.send(to, verificationEmail(code, ttlMinutes), 'EMAIL_VERIFICATION');
  }

  sendPasswordResetEmail(to: string, code: string, ttlMinutes: number): Promise<void> {
    return this.send(to, passwordResetEmail(code, ttlMinutes), 'PASSWORD_RESET');
  }

  /** Comprueba conexión y credenciales al arrancar (sin enviar correos). */
  async verifyConnection(): Promise<boolean> {
    try {
      await this.transporter.verify();
      this.logger.info('SMTP connection verified');
      return true;
    } catch (err) {
      this.logger.error('SMTP connection check failed', { reason: errorKind(err) });
      return false;
    }
  }

  private async send(to: string, content: MailContent, purpose: string): Promise<void> {
    try {
      await this.transporter.sendMail({
        from: this.config.from,
        to,
        subject: content.subject,
        text: content.text,
        html: content.html,
      });
      this.logger.info('Auth email sent', { purpose });
    } catch (err) {
      // Sin el mensaje del proveedor: puede incluir el destinatario o detalles de la cuenta SMTP.
      this.logger.error('Auth email delivery failed', { purpose, reason: errorKind(err) });
      throw new Error('MAIL_DELIVERY_FAILED');
    }
  }
}

function errorKind(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const e = err as { code?: unknown; responseCode?: unknown };
    if (typeof e.code === 'string') return e.code;
    if (typeof e.responseCode === 'number') return `SMTP_${e.responseCode}`;
  }
  return 'UNKNOWN';
}
