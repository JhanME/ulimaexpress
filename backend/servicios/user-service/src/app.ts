import express, { Express } from 'express';
import {
  createAuthMiddleware,
  createErrorMiddleware,
  createHealthRouter,
  DependencyCheck,
  Logger,
  traceMiddleware,
} from '@ulexpress/shared';
import { AuthService } from './application/services/auth.service';
import { UserService } from './application/services/user.service';
import { createUserInternalRoutes, createUserRoutes } from './api/routes/user.routes';

export function createUserApp(params: {
  jwtSecret: string;
  authService: AuthService;
  userService: UserService;
  logger: Logger;
  healthChecks?: DependencyCheck[];
}): Express {
  const app = express();
  // La IP del cliente (límite de login por IP) se toma de X-Forwarded-For solo si la petición
  // llega desde loopback o una red privada: el API Gateway en la red de Docker.
  app.set('trust proxy', 'loopback, uniquelocal');
  app.use(express.json({ limit: '256kb' }));
  app.use(traceMiddleware);

  app.use(createHealthRouter('user-service', params.healthChecks));

  const authMiddleware = createAuthMiddleware({
    jwtSecret: params.jwtSecret,
    isSessionRevoked: (jti) => params.authService.isSessionRevoked(jti),
  });

  const router = createUserRoutes({
    authService: params.authService,
    userService: params.userService,
    authMiddleware,
  });

  // Ruta oficial versionada + alias temporal de compatibilidad con OpenAPI provisional
  app.use('/api/v1', router);
  app.use('/api', router);

  // Los tokens de servicio no tienen sesión persistente: middleware sin chequeo de revocación.
  app.use(
    '/internal/v1',
    createUserInternalRoutes({
      userService: params.userService,
      authMiddleware: createAuthMiddleware({ jwtSecret: params.jwtSecret }),
    }),
  );

  app.use(createErrorMiddleware(params.logger));
  return app;
}
