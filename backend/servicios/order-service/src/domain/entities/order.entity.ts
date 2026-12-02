/**
 * Dominio de Pedidos (RF3.1–RF3.11). Sin dependencias de Express/Knex.
 *
 * CARRITO -> PENDIENTE_PAGO -> PAGADO -> EN_PREPARACION
 *               |                          |-> LISTO_PARA_RECOJO  -> COMPLETADO (PICK-UP)
 *               |                          +-> LISTO_PARA_REPARTO -> COMPLETADO (delivery.delivered)
 *               +-> EXPIRADO
 * CANCELADO cuando las reglas lo permiten. El reembolso tiene estado propio.
 */
export type OrderStatus =
  | 'PENDIENTE_PAGO'
  | 'PAGADO'
  | 'EN_PREPARACION'
  | 'LISTO_PARA_RECOJO'
  | 'LISTO_PARA_REPARTO'
  | 'COMPLETADO'
  | 'EXPIRADO'
  | 'CANCELADO';

export type DeliveryMode = 'PICK-UP' | 'DELIVERY';
export type KitchenStatus = 'EN_PREPARACION' | 'LISTO_PARA_RECOJO' | 'LISTO_PARA_REPARTO';
export type RefundStatus = 'SOLICITADO' | 'PROCESANDO' | 'CONFIRMADO' | 'RECHAZADO';

export interface Place {
  label: string;
  building: string;
  latitude: number;
  longitude: number;
}

export interface DeliveryPoint extends Place {
  id: string;
  active: boolean;
}

export interface CartItem {
  id: string;
  productId: string;
  quantity: number;
  notes: string | null;
}

export interface Cart {
  userId: string;
  cafeteriaId: string | null;
  items: CartItem[];
}

export interface OrderItem {
  productId: string;
  name: string;
  unitPriceCents: number;
  quantity: number;
  notes: string | null;
  lineTotalCents: number;
}

export interface PriceBreakdown {
  subtotalCents: number;
  deliveryFeeCents: number;
  serviceFeeCents: number;
  totalCents: number;
}

export interface Order {
  id: string;
  buyerId: string;
  cafeteriaId: string;
  status: OrderStatus;
  deliveryMode: DeliveryMode;
  pickup: Place;
  dropoff: (Place & { reference: string | null; pointId: string }) | null;
  distanceMeters: number | null;
  items: OrderItem[];
  breakdown: PriceBreakdown;
  expiresAt: Date;
  paidAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDIENTE_PAGO: ['PAGADO', 'EXPIRADO', 'CANCELADO'],
  PAGADO: ['EN_PREPARACION', 'CANCELADO'],
  EN_PREPARACION: ['LISTO_PARA_RECOJO', 'LISTO_PARA_REPARTO', 'CANCELADO'],
  LISTO_PARA_RECOJO: ['COMPLETADO'],
  LISTO_PARA_REPARTO: ['COMPLETADO'],
  COMPLETADO: [],
  EXPIRADO: [],
  CANCELADO: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Valida una transición de cocina según la modalidad (RF3.7). */
export function kitchenTransitionError(
  order: Pick<Order, 'status' | 'deliveryMode'>,
  to: KitchenStatus,
): string | null {
  if (!canTransition(order.status, to)) {
    return `No se puede pasar de ${order.status} a ${to}.`;
  }
  if (to === 'LISTO_PARA_RECOJO' && order.deliveryMode !== 'PICK-UP') {
    return 'LISTO_PARA_RECOJO solo aplica a pedidos PICK-UP.';
  }
  if (to === 'LISTO_PARA_REPARTO' && order.deliveryMode !== 'DELIVERY') {
    return 'LISTO_PARA_REPARTO solo aplica a pedidos DELIVERY.';
  }
  return null;
}

export interface FeePolicy {
  serviceFeeCents: number;
  deliveryBaseFeeCents: number;
  /** Metros incluidos en la tarifa base. */
  deliveryBaseMeters: number;
  deliveryFeePer100mCents: number;
  deliveryFeeMaxCents: number;
}

export const DEFAULT_FEE_POLICY: FeePolicy = {
  serviceFeeCents: 50,
  deliveryBaseFeeCents: 300,
  deliveryBaseMeters: 300,
  deliveryFeePer100mCents: 50,
  deliveryFeeMaxCents: 700,
};

/** Distancia en metros (haversine), redondeada al metro. */
export function distanceMeters(a: Place, b: Place): number {
  const R = 6371000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}

/** Tarifa de delivery por distancia dentro del campus (RF3.3). PICK-UP = 0. */
export function deliveryFeeCents(
  mode: DeliveryMode,
  meters: number | null,
  policy: FeePolicy,
): number {
  if (mode === 'PICK-UP') return 0;
  const m = Math.max(0, meters ?? 0);
  const extraBlocks = Math.ceil(Math.max(0, m - policy.deliveryBaseMeters) / 100);
  return Math.min(
    policy.deliveryBaseFeeCents + extraBlocks * policy.deliveryFeePer100mCents,
    policy.deliveryFeeMaxCents,
  );
}

/** Desglose formal calculado en el servidor con precios unitarios congelados (RF3.3). */
export function computeBreakdown(
  lines: Array<{ unitPriceCents: number; quantity: number }>,
  mode: DeliveryMode,
  meters: number | null,
  policy: FeePolicy,
): PriceBreakdown {
  for (const l of lines) {
    if (!Number.isInteger(l.unitPriceCents) || !Number.isInteger(l.quantity) || l.quantity <= 0) {
      throw new Error('Precios y cantidades deben ser enteros positivos');
    }
  }
  const subtotalCents = lines.reduce((acc, l) => acc + l.unitPriceCents * l.quantity, 0);
  const delivery = deliveryFeeCents(mode, meters, policy);
  const serviceFeeCents = subtotalCents > 0 ? policy.serviceFeeCents : 0;
  return {
    subtotalCents,
    deliveryFeeCents: delivery,
    serviceFeeCents,
    totalCents: subtotalCents + delivery + serviceFeeCents,
  };
}

/** Minutos estimados de traslado a pie (~70 m/min) + 3 min de recojo. */
export function estimatedMinutes(meters: number): number {
  return Math.max(3, Math.ceil(meters / 70) + 3);
}
