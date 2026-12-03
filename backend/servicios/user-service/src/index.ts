import { createLogger, Logger, OutboxDispatcher, RabbitMqClient } from '@ulexpress/shared';
import { loadUserEnv, UserEnv } from './config/env';
import { createUserApp } from './app';
import { AuthService } from './application/services/auth.service';
import { UserService } from './application/services/user.service';
import { createUserDb } from './infrastructure/database/knex';
import {
  KnexAuditRepository,
  KnexRateLimitRepository,
  KnexSessionRepository,
  KnexUserRepository,
  KnexVerificationTokenRepository,
} from './infrastructure/repositories/knex-user.repository';
import { JwtTokenProvider } from './infrastructure/security/jwt-token-provider';
import { ScryptPasswordHasher } from './infrastructure/security/scrypt-password-hasher';
import { ConsoleMailSender, DisabledMailSender } from './infrastructure/mail/console-mail-sender';
import { SmtpMailSenderAdapter } from './infrastructure/mail/smtp-mail-sender.adapter';
import { MailSender } from './domain/ports/security';

function createMailSender(env: UserEnv, logger: Logger): MailSender {
  switch (env.MAIL_TRANSPORT_RESOLVED) {
    case 'smtp': {
      const smtp = new SmtpMailSenderAdapter(
        {
          host: env.SMTP_HOST!,
          port: env.SMTP_PORT,
          secure: env.SMTP_SECURE,
          user: env.SMTP_USER!,
          password: env.SMTP_PASSWORD!,
          from: env.SMTP_FROM!,
        },
        logger,
      );
      void smtp.verifyConnection();
      logger.info('Mail transport: smtp', { host: env.SMTP_HOST, port: env.SMTP_PORT });
      return smtp;
    }
    case 'console':
      logger.warn('DEV ONLY: MAIL_TRANSPORT=console, los codigos se escriben en el log');
      return new ConsoleMailSender(logger);
    default:
      logger.warn(
        'Mail transport disabled: registro y recuperacion responderan 503 hasta configurar SMTP_*',
      );
      return new DisabledMailSender(logger);
  }
}

async function bootstrap() {
  const env = loadUserEnv();
  const logger = createLogger('user-service', env.LOG_LEVEL);
  const db = createUserDb(env);
  const rabbit = new RabbitMqClient(env.RABBITMQ_URL, env.RABBITMQ_EXCHANGE, logger);

  try {
    await rabbit.connect();
  } catch (err) {
    logger.warn('RabbitMQ not ready at startup; outbox will retry', {
      error: err instanceof Error ? err.message : 'Unknown error',
    });
  }

  const outboxDispatcher = new OutboxDispatcher(db, rabbit, logger);
  outboxDispatcher.start();

  const userRepo = new KnexUserRepository(db);
  const sessionRepo = new KnexSessionRepository(db);
  const tokenRepo = new KnexVerificationTokenRepository(db);
  const auditRepo = new KnexAuditRepository(db);

  const mailSender = createMailSender(env, logger);

  const authService = new AuthService(
    userRepo,
    sessionRepo,
    tokenRepo,
    auditRepo,
    new ScryptPasswordHasher(),
    new JwtTokenProvider(env.JWT_SECRET, env.JWT_EXPIRES_IN_SECONDS),
    mailSender,
    new KnexRateLimitRepository(db),
    { codeSecret: env.JWT_SECRET },
  );

  // Los eventos de límite solo importan durante 1 h: se purgan cada hora los de más de 24 h.
  const purgeTimer = setInterval(() => {
    authService.purgeRateLimitEvents().catch((err) =>
      logger.warn('Rate limit purge failed', {
        error: err instanceof Error ? err.message : 'Unknown',
      }),
    );
  }, 3_600_000);
  purgeTimer.unref();
  const userService = new UserService(userRepo, auditRepo);

  const app = createUserApp({
    jwtSecret: env.JWT_SECRET,
    authService,
    userService,
    logger,
    healthChecks: [
      {
        name: 'postgres',
        check: async () => {
          await db.raw('SELECT 1');
          return true;
        },
      },
      {
        name: 'rabbitmq',
        check: async () => rabbit.isConnected(),
      },
    ],
  });

  const server = app.listen(env.PORT, () => {
    logger.info('user-service listening', { port: env.PORT });
  });

  const shutdown = async () => {
    outboxDispatcher.stop();
    server.close();
    await rabbit.close();
    await db.destroy();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

bootstrap().catch((err) => {
  console.error('Fatal error starting user-service:', err);
  process.exit(1);
});
