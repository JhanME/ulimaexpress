import express, { Express } from 'express';
import {
  createAuthMiddleware,
  createErrorMiddleware,
  createHealthRouter,
  DependencyCheck,
  Logger,
  traceMiddleware,
} from '@ulexpress/shared';
import { CatalogService } from './application/services/catalog.service';
import { createCatalogInternalRoutes, createCatalogRoutes } from './api/routes/catalog.routes';

export function createCatalogApp(params: {
  jwtSecret: string;
  catalog: CatalogService;
  logger: Logger;
  healthChecks?: DependencyCheck[];
}): Express {
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  app.use(traceMiddleware);
  app.use(createHealthRouter('catalog-service', params.healthChecks));

  const authMiddleware = createAuthMiddleware({ jwtSecret: params.jwtSecret });
  const router = createCatalogRoutes({ catalog: params.catalog, authMiddleware });

  // Contrato canónico /api/v1 + alias temporal /api (misma política que los demás servicios)
  app.use('/api/v1', router);
  app.use('/api', router);
  app.use('/internal/v1', createCatalogInternalRoutes({ catalog: params.catalog, authMiddleware }));

  app.use(createErrorMiddleware(params.logger));
  return app;
}
