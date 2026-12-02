import { z } from 'zod';

export const registerSchema = z.object({
  fullName: z.string().trim().min(2).max(150),
  email: z.string().trim().email(),
  password: z.string().min(8).max(128),
});

export const verifyEmailSchema = z.object({
  code: z.string().trim().min(6).max(64),
});

export const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(8),
});

export const updateProfileSchema = z.object({
  fullName: z.string().trim().min(2).max(150),
});

export const updateRoleSchema = z.object({
  roles: z.array(z.enum(['STUDENT', 'COURIER', 'CAFETERIA_STAFF', 'SUPPORT', 'ADMIN'])).min(1),
});

export const updateStatusSchema = z.object({
  status: z.enum(['ACTIVO', 'DESHABILITADO']),
  reason: z.string().trim().max(300).optional(),
});

export const courierRoleRequestsQuerySchema = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'SUPERSEDED']).optional(),
});

export const setCourierRoleSchema = z.object({
  enabled: z.boolean(),
});
