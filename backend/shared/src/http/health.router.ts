import { Request, Response, Router } from 'express';

export interface DependencyCheck {
  name: string;
  check: () => Promise<boolean>;
}

/**
 * Expone /health (compatibilidad con OpenAPI provisional), /health/live y /health/ready.
 */
export function createHealthRouter(serviceName: string, checks: DependencyCheck[] = []): Router {
  const router = Router();

  const liveHandler = (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      service: serviceName,
      timestamp: new Date().toISOString(),
    });
  };

  router.get('/health', liveHandler);
  router.get('/health/live', liveHandler);

  router.get('/health/ready', async (_req: Request, res: Response) => {
    const results: Record<string, 'up' | 'down'> = {};
    let allUp = true;

    for (const dep of checks) {
      try {
        const ok = await dep.check();
        results[dep.name] = ok ? 'up' : 'down';
        if (!ok) allUp = false;
      } catch {
        results[dep.name] = 'down';
        allUp = false;
      }
    }

    res.status(allUp ? 200 : 503).json({
      status: allUp ? 'ready' : 'degraded',
      service: serviceName,
      timestamp: new Date().toISOString(),
      dependencies: results,
    });
  });

  return router;
}
