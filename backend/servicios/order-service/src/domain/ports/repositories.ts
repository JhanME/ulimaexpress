import {
  Cart,
  DeliveryPoint,
  KitchenStatus,
  Order,
  OrderStatus,
  Place,
  RefundStatus,
} from '../entities/order.entity';

export interface CatalogProductInfo {
  id: string;
  cafeteriaId: string;
  name: string;
  priceCents: number;
  availability: 'DISPONIBLE' | 'NO_DISPONIBLE';
  sellable: boolean;
}

export interface CatalogCafeteriaInfo {
  id: string;
  name: string;
  status: 'HABILITADA' | 'DESHABILITADA';
  isOpenNow: boolean;
  location: Place;
  managerUserId: string | null;
}

/** Puerto hacia catalog-service (REST síncrono: el comprador espera la respuesta). */
export interface CatalogPort {
  validateProducts(productIds: string[]): Promise<{
    products: CatalogProductInfo[];
    missingProductIds: string[];
    cafeterias: CatalogCafeteriaInfo[];
  }>;
  getCafeteria(cafeteriaId: string): Promise<CatalogCafeteriaInfo | null>;
}

export interface PaymentChargeResult {
  transactionId: string;
  status: 'APPROVED' | 'DECLINED';
  amountCents: number;
}

/** Puerto de pasarela de pago. En desarrollo: adaptador falso determinista. */
export interface PaymentGatewayPort {
  charge(input: {
    orderId: string;
    amountCents: number;
    paymentToken: string;
  }): Promise<PaymentChargeResult>;
}

export interface CartRepository {
  get(userId: string): Promise<Cart>;
  upsertItem(params: {
    userId: string;
    cafeteriaId: string;
    productId: string;
    quantity: number;
    notes: string | null;
  }): Promise<Cart>;
  updateItem(
    userId: string,
    itemId: string,
    patch: { quantity?: number; notes?: string | null },
  ): Promise<Cart>;
  removeItem(userId: string, itemId: string): Promise<Cart>;
  clear(userId: string): Promise<void>;
}

export interface NewOrder {
  order: Omit<Order, 'createdAt' | 'updatedAt' | 'paidAt' | 'status'>;
  idempotencyKey?: string;
  /** Contenido validado del carrito; si cambió antes del bloqueo, el checkout se rechaza. */
  expectedCartItems: Array<{ productId: string; quantity: number }>;
}

export type ConfirmPaymentOutcome =
  | { kind: 'CONFIRMED'; order: Order }
  | { kind: 'ALREADY_PROCESSED'; order: Order }
  | { kind: 'DECLINED'; order: Order }
  | { kind: 'AMOUNT_MISMATCH'; order: Order }
  | { kind: 'EXPIRED'; order: Order }
  | { kind: 'NOT_PAYABLE'; order: Order };

export interface OrderRepository {
  /** Crea el pedido PENDIENTE_PAGO y vacía el carrito en una transacción (con Idempotency-Key opcional). */
  createFromCheckout(input: NewOrder): Promise<{ order: Order; replayed: boolean }>;
  findById(orderId: string): Promise<Order | null>;
  findByIdempotencyKey(userId: string, key: string): Promise<Order | null>;
  listByBuyer(
    buyerId: string,
    filter: { status?: OrderStatus; page: number; pageSize: number },
  ): Promise<{ items: Order[]; total: number }>;
  listByCafeteria(cafeteriaId: string, statuses: OrderStatus[]): Promise<Order[]>;
  /** Aplica un pago de la pasarela de forma idempotente por transactionId (RF3.5). */
  confirmPayment(input: {
    orderId: string;
    transactionId: string;
    amountCents: number;
    status: 'APPROVED' | 'DECLINED';
    provider: string;
    deliveryCode: { hash: string; salt: string; ciphertext: string };
  }): Promise<ConfirmPaymentOutcome>;
  transitionKitchen(params: {
    orderId: string;
    to: KitchenStatus;
    actorId: string;
    readyForDeliveryEvent?: Record<string, unknown>;
  }): Promise<Order>;
  completePickup(orderId: string, actorId: string): Promise<Order>;
  completeFromDelivery(params: {
    eventId: string;
    orderId: string;
    deliveredAt: string;
  }): Promise<boolean>;
  /**
   * RF4.10: Reparto agotó las rondas sin repartidor. Se registra (idempotente por eventId) sin
   * cambiar el estado: Pedidos decide después si esperar, pasar a PICK-UP o cancelar.
   */
  recordNoCourierFound(params: {
    eventId: string;
    orderId: string;
    deliveryId: string;
    rounds: number;
  }): Promise<boolean>;
  cancel(params: {
    orderId: string;
    actorId: string;
    reason: string;
    allowedFrom: OrderStatus[];
  }): Promise<{
    order: Order;
    refund: { id: string; amountCents: number; status: RefundStatus } | null;
  }>;
  expireOverdue(now: Date): Promise<number>;
  getDeliveryCodeCipher(
    orderId: string,
  ): Promise<{ ciphertext: string; usedAt: Date | null } | null>;
  /** Verificación del OTP con conteo de intentos y uso único (RF3.6). */
  verifyDeliveryCode(
    orderId: string,
    check: (hash: string, salt: string) => boolean,
    maxAttempts: number,
  ): Promise<'VALID' | 'INVALID' | 'LOCKED' | 'ALREADY_USED' | 'NOT_FOUND' | 'NOT_DELIVERABLE'>;
}

export interface DeliveryPointRepository {
  list(): Promise<DeliveryPoint[]>;
  findById(id: string): Promise<DeliveryPoint | null>;
}
