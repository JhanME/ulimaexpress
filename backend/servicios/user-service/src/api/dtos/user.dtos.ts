import { z } from 'zod';

/** Política de contraseña (registro y reset): 8-128 caracteres con al menos una letra y un número. */
export const passwordPolicy = z
  .string()
  .min(8, 'La contraseña debe tener al menos 8 caracteres.')
  .max(128)
  .regex(/[A-Za-z]/, 'La contraseña debe incluir al menos una letra.')
  .regex(/[0-9]/, 'La contraseña debe incluir al menos un número.');

const emailField = z.string().trim().min(3).max(255);
const codeField = z
  .string()
  .trim()
  .regex(/^[0-9]{6}$/, 'El código tiene 6 dígitos.');

export const registerSchema = z.object({
  fullName: z.string().trim().min(2).max(150),
  // El dominio institucional lo valida el servicio (400 INVALID_INSTITUTIONAL_EMAIL).
  email: emailField,
  password: passwordPolicy,
});

/** Contrato canónico: correo + código. Nunca se busca una cuenta solo por el código. */
export const verifyEmailSchema = z.object({
  email: emailField,
  code: codeField,
});

export const emailOnlySchema = z.object({
  email: emailField,
});

export const resetPasswordSchema = z.object({
  email: emailField,
  code: codeField,
  newPassword: passwordPolicy,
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
