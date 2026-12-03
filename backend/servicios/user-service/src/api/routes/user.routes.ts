import { NextFunction, Request, Response, Router } from 'express';
import { requireRoles, validateRequest } from '@ulexpress/shared';
import { AuthService } from '../../application/services/auth.service';
import { UserService } from '../../application/services/user.service';
import {
  courierRoleRequestsQuerySchema,
  emailOnlySchema,
  loginSchema,
  registerSchema,
  resetPasswordSchema,
  setCourierRoleSchema,
  updateProfileSchema,
  updateRoleSchema,
  updateStatusSchema,
  verifyEmailSchema,
} from '../dtos/user.dtos';

export function createUserRoutes(params: {
  authService: AuthService;
  userService: UserService;
  authMiddleware: (req: Request, res: Response, next: NextFunction) => Promise<void>;
}): Router {
  const router = Router();
  const { authService, userService, authMiddleware } = params;

  router.post(
    '/auth/register',
    validateRequest({ body: registerSchema }),
    async (req, res, next) => {
      try {
        const result = await authService.register(req.body);
        res.status(201).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/auth/verify',
    validateRequest({ body: verifyEmailSchema }),
    async (req, res, next) => {
      try {
        const result = await authService.verifyEmail(req.body);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Respuesta genérica (202) exista o no la cuenta; 429 con Retry-After al superar los límites.
  router.post(
    '/auth/verification/resend',
    validateRequest({ body: emailOnlySchema }),
    async (req, res, next) => {
      try {
        res.status(202).json(await authService.resendVerification(req.body.email));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/auth/password/forgot',
    validateRequest({ body: emailOnlySchema }),
    async (req, res, next) => {
      try {
        res.status(202).json(await authService.forgotPassword(req.body.email));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/auth/password/reset',
    validateRequest({ body: resetPasswordSchema }),
    async (req, res, next) => {
      try {
        res.status(200).json(await authService.resetPassword(req.body));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post('/auth/login', validateRequest({ body: loginSchema }), async (req, res, next) => {
    try {
      // req.ip respeta X-Forwarded-For solo desde redes privadas (trust proxy en app.ts).
      const result = await authService.login(req.body, { ip: req.ip });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/logout', authMiddleware, async (req, res, next) => {
    try {
      const principal = req.principal!;
      await authService.logout(principal.jti, principal.userId);
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  router.delete('/auth/sessions', authMiddleware, async (req, res, next) => {
    try {
      const principal = req.principal!;
      const result = await authService.revokeAllSessions(principal.userId, principal.userId);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/users/me', authMiddleware, async (req, res, next) => {
    try {
      const profile = await userService.getProfile(req.principal!.userId);
      res.status(200).json(profile);
    } catch (err) {
      next(err);
    }
  });

  router.patch(
    '/users/me',
    authMiddleware,
    validateRequest({ body: updateProfileSchema }),
    async (req, res, next) => {
      try {
        const profile = await userService.updateProfile(req.principal!.userId, req.body.fullName);
        res.status(200).json(profile);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post('/users/me/courier-role-request', authMiddleware, async (req, res, next) => {
    try {
      const result = await userService.requestCourierRole(req.principal!.userId);
      res.status(202).json(result);
    } catch (err) {
      next(err);
    }
  });

  // Debe registrarse antes de /users/:id
  router.get(
    '/users/courier-role-requests',
    authMiddleware,
    requireRoles('ADMIN'),
    validateRequest({ query: courierRoleRequestsQuerySchema }),
    async (req, res, next) => {
      try {
        const status = req.query.status as Parameters<UserService['listCourierRoleRequests']>[0];
        const result = await userService.listCourierRoleRequests(status);
        res.status(200).json({
          items: result.items.map((r) => ({
            id: r.id,
            userId: r.userId,
            status: r.status,
            createdAt: r.createdAt.toISOString(),
            resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
          })),
          total: result.total,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/users/:id',
    authMiddleware,
    requireRoles('ADMIN', 'SUPPORT'),
    async (req, res, next) => {
      try {
        const profile = await userService.getProfile(String(req.params.id));
        res.status(200).json(profile);
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/users/:id/role',
    authMiddleware,
    requireRoles('ADMIN'),
    validateRequest({ body: updateRoleSchema }),
    async (req, res, next) => {
      try {
        const profile = await userService.updateUserRoles(
          String(req.params.id),
          req.body.roles,
          req.principal!.userId,
        );
        res.status(200).json(profile);
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/users/:id/status',
    authMiddleware,
    requireRoles('ADMIN'),
    validateRequest({ body: updateStatusSchema }),
    async (req, res, next) => {
      try {
        const profile = await userService.updateUserStatus(
          String(req.params.id),
          req.body.status,
          req.principal!.userId,
          req.body.reason,
        );
        res.status(200).json(profile);
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/users/:id/courier-role',
    authMiddleware,
    requireRoles('ADMIN'),
    validateRequest({ body: setCourierRoleSchema }),
    async (req, res, next) => {
      try {
        const profile = await userService.setCourierEnabled(
          String(req.params.id),
          req.body.enabled,
          req.principal!.userId,
        );
        res.status(200).json(profile);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

/** Rutas internas servicio-a-servicio (rol SERVICE). No expuestas por el API Gateway. */
export function createUserInternalRoutes(params: {
  userService: UserService;
  authMiddleware: (req: Request, res: Response, next: NextFunction) => Promise<void>;
}): Router {
  const router = Router();
  router.get(
    '/users/:id',
    params.authMiddleware,
    requireRoles('SERVICE'),
    async (req, res, next) => {
      try {
        const profile = await params.userService.getProfile(String(req.params.id));
        // Solo datos mínimos de autorización; sin correo ni nombre.
        res.status(200).json({ id: profile.id, roles: profile.roles, status: profile.status });
      } catch (err) {
        next(err);
      }
    },
  );
  return router;
}
