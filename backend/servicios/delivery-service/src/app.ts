import express, { Express } from 'express';
import {
  createAuthMiddleware,
  createErrorMiddleware,
  createHealthRouter,
  DependencyCheck,
  Logger,
  traceMiddleware,
} from '@ulexpress/shared';
import { CourierService } from './application/services/courier.service';
import { DeliveryService } from './application/services/delivery.service';
import { OfferService } from './application/services/offer.service';
import { createDeliveryRoutes } from './api/routes/delivery.routes';

export function createDeliveryApp(params: {
  jwtSecret: string;
  courierService: CourierService;
  offerService: OfferService;
  deliveryService: DeliveryService;
  logger: Logger;
  healthChecks?: DependencyCheck[];
}): Express {
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  app.use(traceMiddleware);

  app.use(createHealthRouter('delivery-service', params.healthChecks));

  const authMiddleware = createAuthMiddleware({
    jwtSecret: params.jwtSecret,
  });

  const router = createDeliveryRoutes({
    courierService: params.courierService,
    offerService: params.offerService,
    deliveryService: params.deliveryService,
    authMiddleware,
  });

  // Ruta oficial versionada + alias temporal de compatibilidad con OpenAPI provisional
  app.use('/api/v1', router);
  app.use('/api', router);

  app.use(createErrorMiddleware(params.logger));
  return app;
}
