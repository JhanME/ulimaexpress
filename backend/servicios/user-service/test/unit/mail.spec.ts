import nodemailer from 'nodemailer';
import { Logger } from '@ulexpress/shared';
import { loadUserEnv } from '../../src/config/env';
import { SmtpMailSenderAdapter } from '../../src/infrastructure/mail/smtp-mail-sender.adapter';
import { passwordResetEmail, verificationEmail } from '../../src/infrastructure/mail/templates';

const CONFIG = {
  host: 'smtp.example.test',
  port: 587,
  secure: false,
  user: 'cuenta@example.test',
  password: 'app-password-de-prueba',
  from: 'UL Express <cuenta@example.test>',
};

function captureLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const push = (level: string) => (message: string, meta?: Record<string, unknown>) =>
    lines.push(JSON.stringify({ level, message, meta }));
  return {
    lines,
    logger: { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') },
  };
}

describe('plantillas de correo', () => {
  it.each([
    ['verificación', verificationEmail('482019', 15)],
    ['recuperación', passwordResetEmail('482019', 15)],
  ])('%s: UL Express, código, vigencia de 15 min e indicación de ignorar', (_name, mail) => {
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain('UL Express');
      expect(body).toContain('482019');
      expect(body).toContain('15 minutos');
      expect(body).toMatch(/no solicitaste este correo, ignóralo/);
      expect(body).not.toMatch(/Bearer|eyJ|https?:\/\//);
    }
    expect(mail.subject).toContain('UL Express');
  });
});

describe('SmtpMailSenderAdapter (transporte simulado, sin red)', () => {
  it('envía remitente, destinatario, asunto, texto y HTML con el código', async () => {
    const { logger, lines } = captureLogger();
    const transport = nodemailer.createTransport({ jsonTransport: true });
    const sendSpy = jest.spyOn(transport, 'sendMail');
    const adapter = new SmtpMailSenderAdapter(CONFIG, logger, transport);

    await adapter.sendVerificationEmail('ana@aloe.ulima.edu.pe', '123456', 15);

    const sent = sendSpy.mock.calls[0]![0];
    expect(sent.from).toBe(CONFIG.from);
    expect(sent.to).toBe('ana@aloe.ulima.edu.pe');
    expect(String(sent.text)).toContain('123456');
    expect(String(sent.html)).toContain('123456');
    // El log no lleva destinatario, código ni credenciales.
    const log = lines.join('\n');
    expect(log).not.toContain('123456');
    expect(log).not.toContain('ana@aloe');
    expect(log).not.toContain(CONFIG.password);
  });

  it('si el proveedor falla lanza un error genérico y no registra detalles sensibles', async () => {
    const { logger, lines } = captureLogger();
    const transport = nodemailer.createTransport({ jsonTransport: true });
    jest.spyOn(transport, 'sendMail').mockRejectedValue(
      Object.assign(new Error(`535 auth failed for ${CONFIG.user} ${CONFIG.password}`), {
        code: 'EAUTH',
        responseCode: 535,
      }) as never,
    );
    const adapter = new SmtpMailSenderAdapter(CONFIG, logger, transport);

    await expect(
      adapter.sendPasswordResetEmail('ana@aloe.ulima.edu.pe', '654321', 15),
    ).rejects.toThrow('MAIL_DELIVERY_FAILED');
    const log = lines.join('\n');
    expect(log).toContain('EAUTH');
    expect(log).not.toContain(CONFIG.password);
    expect(log).not.toContain(CONFIG.user);
    expect(log).not.toContain('654321');
  });
});

describe('configuración de correo (loadUserEnv)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('sin SMTP_HOST el transporte queda deshabilitado (nunca consola por defecto)', () => {
    delete process.env.MAIL_TRANSPORT;
    delete process.env.SMTP_HOST;
    expect(loadUserEnv().MAIL_TRANSPORT_RESOLVED).toBe('disabled');
  });

  it('MAIL_TRANSPORT=console solo se admite con NODE_ENV=development', () => {
    process.env.MAIL_TRANSPORT = 'console';
    process.env.NODE_ENV = 'production';
    expect(() => loadUserEnv()).toThrow(/console/);
    process.env.NODE_ENV = 'development';
    expect(loadUserEnv().MAIL_TRANSPORT_RESOLVED).toBe('console');
  });

  it('SMTP exige host, usuario, contraseña y remitente, sin revelar valores', () => {
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PASSWORD = 'valor-secreto';
    delete process.env.SMTP_USER;
    delete process.env.SMTP_FROM;
    delete process.env.MAIL_TRANSPORT;
    let message = '';
    try {
      loadUserEnv();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('SMTP_USER');
    expect(message).toContain('SMTP_FROM');
    expect(message).not.toContain('valor-secreto');
  });

  it('valores vacíos de docker-compose cuentan como no definidos; 587 + STARTTLS por defecto', () => {
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_USER = 'cuenta@example.test';
    process.env.SMTP_PASSWORD = 'x';
    process.env.SMTP_FROM = 'UL Express <cuenta@example.test>';
    process.env.SMTP_PORT = '';
    process.env.SMTP_SECURE = '';
    process.env.MAIL_TRANSPORT = '';
    const env = loadUserEnv();
    expect(env.MAIL_TRANSPORT_RESOLVED).toBe('smtp');
    expect(env.SMTP_PORT).toBe(587);
    expect(env.SMTP_SECURE).toBe(false);
  });
});
