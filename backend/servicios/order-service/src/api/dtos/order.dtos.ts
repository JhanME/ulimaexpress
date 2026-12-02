import { z } from 'zod';

const deliveryMode = z.enum(['PICK-UP', 'DELIVERY']);

export const cartQuerySchema = z.object({
  deliveryMode: deliveryMode.default('PICK-UP'),
  dropoffPointId: z.string().trim().min(1).max(64).optional(),
});

export const addCartItemSchema = z.object({
  productId: z.string().trim().min(1).max(64),
  quantity: z.number().int().min(1).max(20),
  notes: z.string().trim().max(200).nullable().optional(),
});

export const updateCartItemSchema = z
  .object({
    quantity: z.number().int().min(1).max(20).optional(),
    notes: z.string().trim().max(200).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Debes enviar al menos un campo.');

export const checkoutSchema = z
  .object({
    deliveryMode,
    dropoffPointId: z.string().trim().min(1).max(64).optional(),
    dropoffReference: z.string().trim().max(120).optional(),
  })
  .refine((v) => v.deliveryMode === 'PICK-UP' || Boolean(v.dropoffPointId), {
    message: 'Para DELIVERY debes elegir un punto de entrega autorizado.',
    path: ['dropoffPointId'],
  });

export const paySchema = z.object({
  /** Token opaco de la pasarela. En desarrollo: cualquier valor aprueba; `tok_declined` rechaza. */
  paymentToken: z.string().trim().min(3).max(200),
});

export const webhookSchema = z.object({
  orderId: z.string().trim().min(1).max(64),
  transactionId: z.string().trim().min(6).max(128),
  amountCents: z.number().int().positive(),
  status: z.enum(['APPROVED', 'DECLINED']),
});

export const kitchenStatusSchema = z.object({
  status: z.enum(['EN_PREPARACION', 'LISTO_PARA_RECOJO', 'LISTO_PARA_REPARTO']),
});

export const cancelSchema = z.object({
  reason: z.string().trim().min(5).max(300),
});

const orderStatus = z.enum([
  'PENDIENTE_PAGO',
  'PAGADO',
  'EN_PREPARACION',
  'LISTO_PARA_RECOJO',
  'LISTO_PARA_REPARTO',
  'COMPLETADO',
  'EXPIRADO',
  'CANCELADO',
]);

export const historyQuerySchema = z.object({
  status: orderStatus.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(10),
});

export const cafeteriaOrdersQuerySchema = z.object({
  status: z
    .string()
    .optional()
    .transform((v) =>
      v ? v.split(',') : ['PAGADO', 'EN_PREPARACION', 'LISTO_PARA_RECOJO', 'LISTO_PARA_REPARTO'],
    )
    .pipe(z.array(orderStatus).min(1)),
});

export const verifyCodeSchema = z.object({
  code: z.string().regex(/^[0-9]{6}$/),
});
