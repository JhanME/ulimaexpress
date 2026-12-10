import crypto from 'crypto';
import {
  AppError,
  AuthenticatedPrincipal,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '@ulexpress/shared';
import {
  computeBreakdown,
  DeliveryMode,
  DeliveryPoint,
  distanceMeters,
  estimatedMinutes,
  FeePolicy,
  KitchenStatus,
  kitchenTransitionError,
  Order,
  OrderStatus,
  PriceBreakdown,
} from '../../domain/entities/order.entity';
import {
  CartRepository,
  CatalogCafeteriaInfo,
  CatalogPort,
  CatalogProductInfo,
  DeliveryPointRepository,
  OrderRepository,
  PaymentGatewayPort,
} from '../../domain/ports/repositories';
import { DeliveryCodeCipher } from '../../infrastructure/security/delivery-code';
import { verifyWebhookSignature } from '../../infrastructure/payment/fake-payment-gateway';

export interface CartLineView {
  id: string;
  productId: string;
  name: string;
  unitPriceCents: number;
  quantity: number;
  notes: string | null;
  lineTotalCents: number;
  sellable: boolean;
}

export interface CartView {
  cafeteriaId: string | null;
  items: CartLineView[];
  deliveryMode: DeliveryMode;
  dropoffPoint: DeliveryPoint | null;
  distanceMeters: number | null;
  breakdown: PriceBreakdown;
  unavailableProductIds: string[];
}

const BUYER_VISIBLE_CODE_STATUSES: OrderStatus[] = [
  'PAGADO',
  'EN_PREPARACION',
  'LISTO_PARA_REPARTO',
];

export class OrderService {
  constructor(
    private readonly carts: CartRepository,
    private readonly orders: OrderRepository,
    private readonly points: DeliveryPointRepository,
    private readonly catalog: CatalogPort,
    private readonly gateway: PaymentGatewayPort & { provider: string },
    private readonly codes: DeliveryCodeCipher,
    private readonly policy: FeePolicy,
    private readonly options: {
      paymentWindowMinutes: number;
      webhookSecret: string;
      otpMaxAttempts: number;
      clock?: () => Date;
    },
  ) {}

  private now(): Date {
    return this.options.clock ? this.options.clock() : new Date();
  }

  // ---------- Carrito (RF3.1, RF3.2, RF3.3) ----------

  private async resolveDropoff(
    mode: DeliveryMode,
    pointId?: string,
  ): Promise<DeliveryPoint | null> {
    if (mode === 'PICK-UP') return null;
    if (!pointId) {
      throw new ValidationError('Para DELIVERY debes elegir un punto de entrega autorizado.', {
        field: 'dropoffPointId',
      });
    }
    const point = await this.points.findById(pointId);
    if (!point || !point.active) {
      throw new ValidationError('El punto de entrega no esta autorizado.', {
        dropoffPointId: pointId,
      });
    }
    return point;
  }

  async getCart(
    userId: string,
    mode: DeliveryMode = 'PICK-UP',
    pointId?: string,
  ): Promise<CartView> {
    const cart = await this.carts.get(userId);
    const dropoff = await this.resolveDropoff(mode, pointId);
    if (cart.items.length === 0) {
      return {
        cafeteriaId: null,
        items: [],
        deliveryMode: mode,
        dropoffPoint: dropoff,
        distanceMeters: null,
        breakdown: computeBreakdown([], mode, null, this.policy),
        unavailableProductIds: [],
      };
    }
    const validation = await this.catalog.validateProducts(cart.items.map((i) => i.productId));
    const byId = new Map(validation.products.map((p) => [p.id, p]));
    const cafeteria = validation.cafeterias.find((c) => c.id === cart.cafeteriaId) ?? null;
    const meters = dropoff && cafeteria ? distanceMeters(cafeteria.location, dropoff) : null;
    const lines: CartLineView[] = cart.items.map((i) => {
      const p = byId.get(i.productId);
      const unit = p?.priceCents ?? 0;
      return {
        id: i.id,
        productId: i.productId,
        name: p?.name ?? 'Producto no disponible',
        unitPriceCents: unit,
        quantity: i.quantity,
        notes: i.notes,
        lineTotalCents: unit * i.quantity,
        sellable: Boolean(p?.sellable),
      };
    });
    const sellableLines = lines.filter((l) => l.sellable);
    return {
      cafeteriaId: cart.cafeteriaId,
      items: lines,
      deliveryMode: mode,
      dropoffPoint: dropoff,
      distanceMeters: meters,
      breakdown: computeBreakdown(sellableLines, mode, meters, this.policy),
      unavailableProductIds: lines.filter((l) => !l.sellable).map((l) => l.productId),
    };
  }

  async addItem(
    userId: string,
    input: { productId: string; quantity: number; notes?: string | null },
  ): Promise<CartView> {
    const validation = await this.catalog.validateProducts([input.productId]);
    const product = validation.products[0];
    if (!product) throw new NotFoundError('El producto no existe.', 'PRODUCT_NOT_FOUND');
    if (!product.sellable) {
      throw new ConflictError(
        'El producto no esta disponible para la venta.',
        'PRODUCT_UNAVAILABLE',
      );
    }
    const cart = await this.carts.get(userId);
    if (cart.items.length > 0 && cart.cafeteriaId && cart.cafeteriaId !== product.cafeteriaId) {
      throw new ConflictError(
        'El carrito solo puede contener productos de una misma cafeteria.',
        'CART_DIFFERENT_CAFETERIA',
      );
    }
    await this.carts.upsertItem({
      userId,
      cafeteriaId: product.cafeteriaId,
      productId: product.id,
      quantity: input.quantity,
      notes: input.notes ?? null,
    });
    return this.getCart(userId);
  }

  async updateItem(
    userId: string,
    itemId: string,
    patch: { quantity?: number; notes?: string | null },
  ) {
    await this.carts.updateItem(userId, itemId, patch);
    return this.getCart(userId);
  }

  async removeItem(userId: string, itemId: string) {
    await this.carts.removeItem(userId, itemId);
    return this.getCart(userId);
  }

  async clearCart(userId: string): Promise<void> {
    await this.carts.clear(userId);
  }

  listDeliveryPoints() {
    return this.points.list();
  }

  // ---------- Checkout (RF3.4) ----------

  async checkout(
    userId: string,
    input: { deliveryMode: DeliveryMode; dropoffPointId?: string; dropoffReference?: string },
    idempotencyKey?: string,
  ): Promise<{ order: Order; replayed: boolean }> {
    if (idempotencyKey) {
      const previous = await this.orders.findByIdempotencyKey(userId, idempotencyKey);
      if (previous) return { order: previous, replayed: true };
    }
    const cart = await this.carts.get(userId);
    if (cart.items.length === 0 || !cart.cafeteriaId) {
      throw new ConflictError('Tu carrito esta vacio.', 'CART_EMPTY');
    }
    const dropoffPoint = await this.resolveDropoff(input.deliveryMode, input.dropoffPointId);
    const validation = await this.catalog.validateProducts(cart.items.map((i) => i.productId));
    const byId = new Map<string, CatalogProductInfo>(validation.products.map((p) => [p.id, p]));
    const unavailable = cart.items
      .filter((i) => !byId.get(i.productId)?.sellable)
      .map((i) => i.productId);
    if (unavailable.length > 0) {
      throw new AppError(409, 'PRODUCT_UNAVAILABLE', 'Algunos productos ya no estan disponibles.', {
        productIds: unavailable,
      });
    }
    const cafeteria: CatalogCafeteriaInfo | undefined = validation.cafeterias.find(
      (c) => c.id === cart.cafeteriaId,
    );
    if (!cafeteria || cafeteria.status !== 'HABILITADA' || !cafeteria.isOpenNow) {
      throw new ConflictError(
        'La cafeteria no esta atendiendo en este momento.',
        'CAFETERIA_CLOSED',
      );
    }

    const items = cart.items.map((i) => {
      const p = byId.get(i.productId)!;
      return {
        productId: p.id,
        name: p.name,
        unitPriceCents: p.priceCents, // precio congelado al momento del cálculo
        quantity: i.quantity,
        notes: i.notes,
        lineTotalCents: p.priceCents * i.quantity,
      };
    });
    const meters = dropoffPoint ? distanceMeters(cafeteria.location, dropoffPoint) : null;
    const breakdown = computeBreakdown(items, input.deliveryMode, meters, this.policy);
    const now = this.now();

    return this.orders.createFromCheckout({
      idempotencyKey,
      expectedCartItems: cart.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
      order: {
        id: `ord-${crypto.randomUUID()}`,
        buyerId: userId,
        cafeteriaId: cafeteria.id,
        deliveryMode: input.deliveryMode,
        pickup: cafeteria.location,
        dropoff: dropoffPoint
          ? {
              pointId: dropoffPoint.id,
              label: dropoffPoint.label,
              building: dropoffPoint.building,
              latitude: dropoffPoint.latitude,
              longitude: dropoffPoint.longitude,
              reference: input.dropoffReference ?? null,
            }
          : null,
        distanceMeters: meters,
        items,
        breakdown,
        expiresAt: new Date(now.getTime() + this.options.paymentWindowMinutes * 60_000),
      },
    });
  }

  // ---------- Pago (RF3.5, RF3.6) ----------

  private async requireBuyerOrder(userId: string, orderId: string): Promise<Order> {
    const order = await this.orders.findById(orderId);
    if (!order || order.buyerId !== userId) {
      throw new NotFoundError('No se encontro el pedido.', 'ORDER_NOT_FOUND');
    }
    return order;
  }

  async pay(userId: string, orderId: string, paymentToken: string): Promise<Order> {
    const order = await this.requireBuyerOrder(userId, orderId);
    if (order.status !== 'PENDIENTE_PAGO') {
      throw new ConflictError(
        `El pedido no admite pago en estado ${order.status}.`,
        'ORDER_NOT_PAYABLE',
      );
    }
    if (order.expiresAt.getTime() <= this.now().getTime()) {
      await this.orders.expireOverdue(this.now());
      throw new ConflictError('La ventana de pago expiro.', 'ORDER_EXPIRED');
    }
    // Antes de cobrar se valida nuevamente la disponibilidad publicada (RF3.4).
    const validation = await this.catalog.validateProducts(order.items.map((i) => i.productId));
    const sellable = new Set(validation.products.filter((p) => p.sellable).map((p) => p.id));
    const unavailable = order.items
      .filter((i) => !sellable.has(i.productId))
      .map((i) => i.productId);
    if (unavailable.length > 0) {
      throw new AppError(409, 'PRODUCT_UNAVAILABLE', 'Algunos productos ya no estan disponibles.', {
        productIds: unavailable,
      });
    }
    const charge = await this.gateway.charge({
      orderId: order.id,
      amountCents: order.breakdown.totalCents,
      paymentToken,
    });
    return this.applyPayment({ orderId: order.id, ...charge, provider: this.gateway.provider });
  }

  async handleWebhook(
    rawBody: string,
    signature: string | undefined,
    body: {
      orderId: string;
      transactionId: string;
      amountCents: number;
      status: 'APPROVED' | 'DECLINED';
    },
    pathOrderId: string,
  ): Promise<Order> {
    if (!verifyWebhookSignature(rawBody, signature, this.options.webhookSecret)) {
      throw new UnauthorizedError('Firma de webhook invalida.', 'INVALID_WEBHOOK_SIGNATURE');
    }
    if (body.orderId !== pathOrderId) {
      throw new ValidationError('El pedido del webhook no coincide con la ruta.');
    }
    return this.applyPayment({ ...body, provider: 'webhook' });
  }

  private async applyPayment(input: {
    orderId: string;
    transactionId: string;
    amountCents: number;
    status: 'APPROVED' | 'DECLINED';
    provider: string;
  }): Promise<Order> {
    const generated = this.codes.generate();
    const outcome = await this.orders.confirmPayment({
      ...input,
      deliveryCode: {
        hash: generated.hash,
        salt: generated.salt,
        ciphertext: generated.ciphertext,
      },
    });
    switch (outcome.kind) {
      case 'CONFIRMED':
      case 'ALREADY_PROCESSED':
        return outcome.order;
      case 'DECLINED':
        throw new AppError(402, 'PAYMENT_DECLINED', 'El pago fue rechazado por la pasarela.');
      case 'AMOUNT_MISMATCH':
        throw new AppError(
          422,
          'PAYMENT_AMOUNT_MISMATCH',
          'El monto pagado no coincide con el total del pedido.',
        );
      case 'EXPIRED':
        throw new ConflictError('La ventana de pago expiro.', 'ORDER_EXPIRED');
      case 'NOT_PAYABLE':
        throw new ConflictError(
          `El pedido no admite pago en estado ${outcome.order.status}.`,
          'ORDER_NOT_PAYABLE',
        );
    }
  }

  // ---------- Consulta (RF3.10) ----------

  private async isCafeteriaManager(
    principal: AuthenticatedPrincipal,
    cafeteriaId: string,
  ): Promise<boolean> {
    if (!principal.roles.includes('CAFETERIA_STAFF')) return false;
    const cafeteria = await this.catalog.getCafeteria(cafeteriaId);
    return cafeteria?.managerUserId === principal.userId;
  }

  async getOrder(
    principal: AuthenticatedPrincipal,
    orderId: string,
  ): Promise<{ order: Order; deliveryCode: string | null }> {
    const order = await this.orders.findById(orderId);
    if (!order) throw new NotFoundError('No se encontro el pedido.', 'ORDER_NOT_FOUND');
    const isBuyer = order.buyerId === principal.userId;
    const privileged = principal.roles.includes('ADMIN') || principal.roles.includes('SUPPORT');
    if (!isBuyer && !privileged && !(await this.isCafeteriaManager(principal, order.cafeteriaId))) {
      throw new NotFoundError('No se encontro el pedido.', 'ORDER_NOT_FOUND');
    }
    let deliveryCode: string | null = null;
    // El código solo lo ve el comprador, y solo mientras el pedido DELIVERY está en curso.
    if (
      isBuyer &&
      order.deliveryMode === 'DELIVERY' &&
      BUYER_VISIBLE_CODE_STATUSES.includes(order.status)
    ) {
      const stored = await this.orders.getDeliveryCodeCipher(order.id);
      if (stored && !stored.usedAt) deliveryCode = this.codes.decrypt(stored.ciphertext);
    }
    return { order, deliveryCode };
  }

  listHistory(buyerId: string, filter: { status?: OrderStatus; page: number; pageSize: number }) {
    return this.orders.listByBuyer(buyerId, filter);
  }

  async listCafeteriaOrders(
    principal: AuthenticatedPrincipal,
    cafeteriaId: string,
    statuses: OrderStatus[],
  ) {
    if (
      !principal.roles.includes('ADMIN') &&
      !(await this.isCafeteriaManager(principal, cafeteriaId))
    ) {
      throw new ForbiddenError('No administras esta cafeteria.', 'NOT_CAFETERIA_MANAGER');
    }
    return this.orders.listByCafeteria(cafeteriaId, statuses);
  }

  // ---------- Preparación, recojo y cierre (RF3.7, RF3.8, RF3.11) ----------

  async updateKitchenStatus(
    principal: AuthenticatedPrincipal,
    orderId: string,
    to: KitchenStatus,
  ): Promise<Order> {
    const order = await this.orders.findById(orderId);
    if (!order) throw new NotFoundError('No se encontro el pedido.', 'ORDER_NOT_FOUND');
    if (
      !principal.roles.includes('ADMIN') &&
      !(await this.isCafeteriaManager(principal, order.cafeteriaId))
    ) {
      throw new ForbiddenError(
        'Solo el encargado de la cafeteria puede actualizar la preparacion.',
        'NOT_CAFETERIA_MANAGER',
      );
    }
    const error = kitchenTransitionError(order, to);
    if (error) throw new ConflictError(error, 'INVALID_ORDER_TRANSITION');

    let readyForDeliveryEvent: Record<string, unknown> | undefined;
    if (to === 'LISTO_PARA_REPARTO' && order.dropoff) {
      const meters = order.distanceMeters ?? distanceMeters(order.pickup, order.dropoff);
      // RF3.8: solicitud de reparto con origen, destino y compensación (sin datos personales).
      readyForDeliveryEvent = {
        orderId: order.id,
        buyerId: order.buyerId,
        cafeteriaId: order.cafeteriaId,
        pickup: order.pickup,
        dropoff: {
          label: order.dropoff.reference
            ? `${order.dropoff.label} - ${order.dropoff.reference}`
            : order.dropoff.label,
          building: order.dropoff.building,
          latitude: order.dropoff.latitude,
          longitude: order.dropoff.longitude,
        },
        distanceMeters: meters,
        estimatedMinutes: estimatedMinutes(meters),
        compensationCents: order.breakdown.deliveryFeeCents,
        currency: 'PEN',
        readyAt: this.now().toISOString(),
      };
    }
    return this.orders.transitionKitchen({
      orderId,
      to,
      actorId: principal.userId,
      readyForDeliveryEvent,
    });
  }

  async confirmPickup(principal: AuthenticatedPrincipal, orderId: string): Promise<Order> {
    const order = await this.orders.findById(orderId);
    if (!order) throw new NotFoundError('No se encontro el pedido.', 'ORDER_NOT_FOUND');
    const allowed =
      order.buyerId === principal.userId ||
      (await this.isCafeteriaManager(principal, order.cafeteriaId));
    if (!allowed) throw new NotFoundError('No se encontro el pedido.', 'ORDER_NOT_FOUND');
    if (order.deliveryMode !== 'PICK-UP' || order.status !== 'LISTO_PARA_RECOJO') {
      throw new ConflictError(
        'El pedido no esta listo para recojo presencial.',
        'INVALID_ORDER_TRANSITION',
      );
    }
    return this.orders.completePickup(orderId, principal.userId);
  }

  handleDeliveryDelivered(eventId: string, data: { orderId?: unknown; deliveredAt?: unknown }) {
    if (typeof data.orderId !== 'string') return Promise.resolve(false);
    return this.orders.completeFromDelivery({
      eventId,
      orderId: data.orderId,
      deliveredAt:
        typeof data.deliveredAt === 'string' ? data.deliveredAt : this.now().toISOString(),
    });
  }

  handleDeliveryNoCourier(
    eventId: string,
    data: { orderId?: unknown; deliveryId?: unknown; rounds?: unknown },
  ) {
    if (typeof data.orderId !== 'string' || typeof data.deliveryId !== 'string') {
      return Promise.resolve(false);
    }
    return this.orders.recordNoCourierFound({
      eventId,
      orderId: data.orderId,
      deliveryId: data.deliveryId,
      rounds: typeof data.rounds === 'number' ? data.rounds : 0,
    });
  }

  // ---------- Cancelación (RF3.9) ----------

  async cancel(principal: AuthenticatedPrincipal, orderId: string, reason: string) {
    const order = await this.orders.findById(orderId);
    if (!order) throw new NotFoundError('No se encontro el pedido.', 'ORDER_NOT_FOUND');
    const support = principal.roles.includes('SUPPORT') || principal.roles.includes('ADMIN');
    if (order.buyerId !== principal.userId && !support) {
      throw new NotFoundError('No se encontro el pedido.', 'ORDER_NOT_FOUND');
    }
    // El comprador cancela antes de la preparación; soporte puede autorizar hasta EN_PREPARACION.
    const allowedFrom: OrderStatus[] = support
      ? ['PENDIENTE_PAGO', 'PAGADO', 'EN_PREPARACION']
      : ['PENDIENTE_PAGO', 'PAGADO'];
    return this.orders.cancel({ orderId, actorId: principal.userId, reason, allowedFrom });
  }

  expireOverdue() {
    return this.orders.expireOverdue(this.now());
  }

  // ---------- Interno: validación del OTP por delivery-service ----------

  verifyDeliveryCode(orderId: string, code: string) {
    return this.orders.verifyDeliveryCode(
      orderId,
      (hash, salt) => DeliveryCodeCipher.matches(code, hash, salt),
      this.options.otpMaxAttempts,
    );
  }
}
