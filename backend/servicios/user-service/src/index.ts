import { createLogger, OutboxDispatcher, RabbitMqClient } from '@ulexpress/shared';
import { loadUserEnv } from './config/env';
import { createUserApp } from './app';
import { AuthService } from './application/services/auth.service';
import { UserService } from './application/services/user.service';
import { createUserDb } from './infrastructure/database/knex';
import {
  KnexAuditRepository,
  KnexSessionRepository,
  KnexUserRepository,
  KnexVerificationTokenRepository,
} from './infrastructure/repositories/knex-user.repository';
import { JwtTokenProvider } from './infrastructure/security/jwt-token-provider';
import { ScryptPasswordHasher } from './infrastructure/security/scrypt-password-hasher';
import { ConsoleMailSender } from './infrastructure/mail/console-mail-sender';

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

  const authService = new AuthService(
    userRepo,
    sessionRepo,
    tokenRepo,
    auditRepo,
    new ScryptPasswordHasher(),
    new JwtTokenProvider(env.JWT_SECRET, env.JWT_EXPIRES_IN_SECONDS),
    new ConsoleMailSender(logger),
  );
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
