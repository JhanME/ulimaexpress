import express, { Express, NextFunction, Request, Response } from 'express';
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
import { LeaseState, notLeaseHolderError } from './infrastructure/lease/writer-lease';

/** ESC-18: identidad de la instancia y estado del lease de escritor. */
export interface InstanceInfo {
  id: string;
  role: 'primary' | 'standby';
  /** Sin lease (pruebas): la instancia se considera escritora. */
  lease?: { isHolder: () => boolean; state: () => LeaseState };
}

export function createDeliveryApp(params: {
  jwtSecret: string;
  courierService: CourierService;
  offerService: OfferService;
  deliveryService: DeliveryService;
  logger: Logger;
  healthChecks?: DependencyCheck[];
  instance?: InstanceInfo;
}): Express {
  const app = express();
  const instance: InstanceInfo = params.instance ?? { id: 'delivery-primary', role: 'primary' };
  const isWriter = () => (instance.lease ? instance.lease.isHolder() : true);
  app.use(express.json({ limit: '256kb' }));
  app.use(traceMiddleware);
  app.use(createInstanceMiddleware(instance, isWriter, params.logger));

  // 200 solo si esta instancia tiene el lease vigente (escritora); 503 si no.
  app.get('/health/writer', (_req, res) => {
    const state = instance.lease?.state();
    res.status(isWriter() ? 200 : 503).json({
      service: 'delivery-service',
      instance: instance.id,
      role: instance.role,
      writer: isWriter(),
      ...(state ? { lease: state } : {}),
    });
  });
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

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Marca cada respuesta con la instancia que la atendió (cabecera + log) y rechaza escrituras,
 * antes de ejecutar nada, si esta instancia no tiene el lease. El fencing token en PostgreSQL es
 * la garantía final; esto solo evita trabajo inútil.
 */
function createInstanceMiddleware(instance: InstanceInfo, isWriter: () => boolean, logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('X-Delivery-Instance', instance.id);
    if (!req.path.startsWith('/health')) {
      const startedAt = Date.now();
      res.on('finish', () => {
        logger.info('request served', {
          instance: instance.id,
          role: instance.role,
          writer: isWriter(),
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: Date.now() - startedAt,
          traceId: req.traceId,
        });
      });
    }
    if (!READ_METHODS.has(req.method) && !isWriter()) {
      next(notLeaseHolderError());
      return;
    }
    next();
  };
}
