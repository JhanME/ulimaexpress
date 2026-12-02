import { NextFunction, Request, Response } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { ForbiddenError, UnauthorizedError } from '../errors/app-error';

export type UserRole = 'STUDENT' | 'COURIER' | 'CAFETERIA_STAFF' | 'SUPPORT' | 'ADMIN' | 'SERVICE';

export interface AuthenticatedPrincipal {
  userId: string;
  jti: string;
  roles: UserRole[];
  fullName?: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      principal?: AuthenticatedPrincipal;
    }
  }
}

export interface AuthMiddlewareOptions {
  jwtSecret: string;
  isSessionRevoked?: (jti: string, userId: string) => Promise<boolean>;
}

/**
 * Middleware de autenticación JWT. Valida firma, expiración y opcionalmente revocación de sesión.
 */
export function createAuthMiddleware(options: AuthMiddlewareOptions) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const header = req.header('authorization');
      if (!header || !header.startsWith('Bearer ')) {
        throw new UnauthorizedError('Debes iniciar sesion nuevamente.');
      }

      const token = header.slice('Bearer '.length).trim();
      if (!token) {
        throw new UnauthorizedError('Debes iniciar sesion nuevamente.');
      }

      let decoded: jwt.JwtPayload;
      try {
        const verified = jwt.verify(token, options.jwtSecret);
        if (typeof verified === 'string') {
          throw new UnauthorizedError('Token invalido.');
        }
        decoded = verified;
      } catch {
        throw new UnauthorizedError('Debes iniciar sesion nuevamente.');
      }

      const userId = typeof decoded.sub === 'string' ? decoded.sub : '';
      const jti = typeof decoded.jti === 'string' ? decoded.jti : '';
      const rawRoles = Array.isArray(decoded.roles) ? decoded.roles : [];
      const roles = rawRoles.filter((r): r is UserRole => typeof r === 'string');

      if (!userId || !jti) {
        throw new UnauthorizedError('Token invalido.');
      }

      if (options.isSessionRevoked) {
        const revoked = await options.isSessionRevoked(jti, userId);
        if (revoked) {
          throw new UnauthorizedError('La sesion fue revocada.');
        }
      }

      req.principal = {
        userId,
        jti,
        roles,
        fullName: typeof decoded.fullName === 'string' ? decoded.fullName : undefined,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Middleware de autorización por rol (RBAC).
 */
export function requireRoles(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const principal = req.principal;
    if (!principal) {
      next(new UnauthorizedError('Debes iniciar sesion nuevamente.'));
      return;
    }

    const hasRole = allowedRoles.some((role) => principal.roles.includes(role));
    if (!hasRole) {
      next(new ForbiddenError('No tienes permiso para realizar esta accion.'));
      return;
    }

    next();
  };
}

/**
 * Emite un JWT de servicio de vida corta (60 s) para llamadas internas servicio-a-servicio.
 * Solo concede el rol SERVICE; las rutas /internal lo exigen y el gateway no las expone.
 */
export function signServiceToken(secret: string, serviceName: string, ttlSeconds = 60): string {
  return jwt.sign({ roles: ['SERVICE'], fullName: serviceName }, secret, {
    subject: `svc:${serviceName}`,
    jwtid: crypto.randomUUID(),
    expiresIn: ttlSeconds,
  });
}
