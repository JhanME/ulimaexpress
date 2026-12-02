import { z } from 'zod';

export const availabilitySchema = z.object({
  availability: z.enum(['DISPONIBLE', 'NO_DISPONIBLE']),
  locationConsent: z.boolean(),
});

export const locationUpdateSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyMeters: z.number().min(0).optional(),
  capturedAt: z.string().datetime({ offset: true }),
});

export const offersQuerySchema = z.object({
  status: z.enum(['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'INVALIDATED']).optional(),
});

export const confirmationSchema = z.object({
  code: z.string().regex(/^[0-9]{6}$/, 'El codigo debe tener 6 digitos.'),
});

export const abandonmentSchema = z.object({
  reason: z.enum(['EMERGENCY', 'VEHICLE_ISSUE', 'PERSONAL', 'OTHER']),
  notes: z.string().max(500).optional(),
});

export const incidentSchema = z.object({
  type: z.enum(['ACCIDENT', 'ORDER_DAMAGED', 'CUSTOMER_UNAVAILABLE', 'SECURITY', 'OTHER']),
  description: z.string().min(5).max(1000),
  evidenceUrls: z.array(z.string().url()).max(5).optional(),
});
