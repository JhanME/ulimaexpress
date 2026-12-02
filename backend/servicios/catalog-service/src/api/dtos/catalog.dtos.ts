import { z } from 'zod';

const hhmm = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, 'Formato HH:mm');

export const placeSchema = z.object({
  label: z.string().trim().min(2).max(120),
  building: z.string().trim().min(1).max(80),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

export const openingHoursSchema = z.object({ opensAt: hhmm, closesAt: hhmm });

export const listCafeteriasQuerySchema = z.object({
  building: z.string().trim().min(1).max(80).optional(),
  includeDisabled: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

export const createCafeteriaSchema = z.object({
  name: z.string().trim().min(2).max(150),
  location: placeSchema,
  openingHours: openingHoursSchema,
  managerUserId: z.string().trim().min(1).max(64).optional(),
});

export const updateCafeteriaSchema = z
  .object({
    name: z.string().trim().min(2).max(150).optional(),
    location: placeSchema.optional(),
    openingHours: openingHoursSchema.optional(),
    status: z.enum(['HABILITADA', 'DESHABILITADA']).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Debes enviar al menos un campo.');

export const assignManagerSchema = z.object({
  managerUserId: z.string().trim().min(1).max(64),
  reason: z.string().trim().max(300).optional(),
});

export const createCategorySchema = z.object({
  name: z.string().trim().min(2).max(80),
  sortOrder: z.number().int().min(0).max(1000).optional(),
});

export const updateCategorySchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    sortOrder: z.number().int().min(0).max(1000).optional(),
    active: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Debes enviar al menos un campo.');

/** Precios siempre en céntimos enteros para evitar errores de punto flotante. */
const priceCents = z.number().int().positive().max(100000);

export const createProductSchema = z.object({
  categoryId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(2).max(150),
  description: z.string().trim().max(1000).default(''),
  imageUrl: z.string().url().nullable().optional(),
  priceCents,
  availability: z.enum(['DISPONIBLE', 'NO_DISPONIBLE']).optional(),
});

export const updateProductSchema = z
  .object({
    name: z.string().trim().min(2).max(150).optional(),
    description: z.string().trim().max(1000).optional(),
    categoryId: z.string().trim().min(1).max(64).optional(),
    imageUrl: z.string().url().nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Debes enviar al menos un campo.');

export const updatePriceSchema = z.object({ priceCents });

export const updateAvailabilitySchema = z.object({
  availability: z.enum(['DISPONIBLE', 'NO_DISPONIBLE']),
});

export const catalogQuerySchema = z.object({
  categoryId: z.string().trim().min(1).max(64).optional(),
});

export const validateBatchSchema = z.object({
  productIds: z.array(z.string().trim().min(1).max(64)).min(1).max(50),
});
