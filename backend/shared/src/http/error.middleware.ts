import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError, RateLimitError } from '../errors/app-error';
import { Logger } from '../logging/logger';

export function createErrorMiddleware(logger: Logger) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const traceId = req.traceId ?? 'unknown';

    if (err instanceof AppError) {
      if (err.statusCode >= 500) {
        logger.error(err.message, { traceId, code: err.code });
      }
      if (err instanceof RateLimitError && err.retryAfterSeconds !== undefined) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.retryAfterSeconds))));
      }
      res.status(err.statusCode).json({
        code: err.code,
        message: err.message,
        traceId,
        ...(err.details ? { details: err.details } : {}),
      });
      return;
    }

    if (err instanceof ZodError) {
      res.status(400).json({
        code: 'VALIDATION_ERROR',
        message: 'Revisa los datos enviados.',
        traceId,
        details: {
          issues: err.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        },
      });
      return;
    }

    logger.error('Unhandled unexpected error', {
      traceId,
      errorName: err instanceof Error ? err.name : 'UnknownError',
    });

    res.status(500).json({
      code: 'INTERNAL_ERROR',
      message: 'Ocurrio un error interno inesperado.',
      traceId,
    });
  };
}
