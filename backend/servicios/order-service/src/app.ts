import express, { Express, Request } from 'express';
import {
  createAuthMiddleware,
  createErrorMiddleware,
  createHealthRouter,
  DependencyCheck,
  Logger,
  traceMiddleware,
} from '@ulexpress/shared';
import { OrderService } from './application/services/order.service';
import { createOrderInternalRoutes, createOrderRoutes } from './api/routes/order.routes';

export function createOrderApp(params: {
  jwtSecret: string;
  orders: OrderService;
  logger: Logger;
  healthChecks?: DependencyCheck[];
}): Express {
  const app = express();
  // Conserva el cuerpo crudo para verificar la firma HMAC del webhook de pago.
  app.use(
    express.json({
      limit: '256kb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString('utf-8');
      },
    }),
  );
  app.use(traceMiddleware);
  app.use(createHealthRouter('order-service', params.healthChecks));

  const authMiddleware = createAuthMiddleware({ jwtSecret: params.jwtSecret });
  const router = createOrderRoutes({ orders: params.orders, authMiddleware });

  app.use('/api/v1', router);
  app.use('/api', router);
  app.use('/internal/v1', createOrderInternalRoutes({ orders: params.orders, authMiddleware }));

  app.use(createErrorMiddleware(params.logger));
  return app;
}
