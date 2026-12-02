import { NextFunction, Request, Response, Router } from 'express';
import { money, readIdempotencyKey, requireRoles, validateRequest } from '@ulexpress/shared';
import { CartView, OrderService } from '../../application/services/order.service';
import { DeliveryMode, Order, OrderStatus } from '../../domain/entities/order.entity';
import {
  addCartItemSchema,
  cafeteriaOrdersQuerySchema,
  cancelSchema,
  cartQuerySchema,
  checkoutSchema,
  historyQuerySchema,
  kitchenStatusSchema,
  paySchema,
  updateCartItemSchema,
  verifyCodeSchema,
  webhookSchema,
} from '../dtos/order.dtos';

type Handler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

function h(fn: (req: Request, res: Response) => Promise<void>): Handler {
  return async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (err) {
      next(err);
    }
  };
}

function breakdown(b: Order['breakdown']) {
  return {
    subtotal: money(b.subtotalCents),
    deliveryFee: money(b.deliveryFeeCents),
    serviceFee: money(b.serviceFeeCents),
    total: money(b.totalCents),
  };
}

export function serializeCart(c: CartView) {
  return {
    cafeteriaId: c.cafeteriaId,
    deliveryMode: c.deliveryMode,
    dropoffPoint: c.dropoffPoint,
    distanceMeters: c.distanceMeters,
    items: c.items.map((i) => ({
      id: i.id,
      productId: i.productId,
      name: i.name,
      unitPrice: money(i.unitPriceCents),
      quantity: i.quantity,
      notes: i.notes,
      lineTotal: money(i.lineTotalCents),
      sellable: i.sellable,
    })),
    breakdown: breakdown(c.breakdown),
    unavailableProductIds: c.unavailableProductIds,
  };
}

export function serializeOrder(o: Order, deliveryCode: string | null = null) {
  return {
    id: o.id,
    buyerId: o.buyerId,
    cafeteriaId: o.cafeteriaId,
    status: o.status,
    deliveryMode: o.deliveryMode,
    pickup: o.pickup,
    dropoff: o.dropoff,
    distanceMeters: o.distanceMeters,
    items: o.items.map((i) => ({
      productId: i.productId,
      name: i.name,
      unitPrice: money(i.unitPriceCents),
      quantity: i.quantity,
      notes: i.notes,
      lineTotal: money(i.lineTotalCents),
    })),
    breakdown: breakdown(o.breakdown),
    payment:
      o.status === 'PENDIENTE_PAGO'
        ? {
            reference: o.id,
            amount: money(o.breakdown.totalCents),
            expiresAt: o.expiresAt.toISOString(),
          }
        : null,
    // OTP visible solo para el comprador (null para cualquier otro actor)
    deliveryCode,
    expiresAt: o.expiresAt.toISOString(),
    paidAt: o.paidAt ? o.paidAt.toISOString() : null,
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
  };
}

export function createOrderRoutes(params: {
  orders: OrderService;
  authMiddleware: Handler;
}): Router {
  const router = Router();
  const { orders, authMiddleware: auth } = params;
  const buyer = requireRoles('STUDENT');

  // ---- Puntos de entrega y carrito ----
  router.get(
    '/delivery-points',
    auth,
    h(async (_req, res) => {
      const items = await orders.listDeliveryPoints();
      res.status(200).json({ items, total: items.length });
    }),
  );

  router.get(
    '/cart',
    auth,
    buyer,
    validateRequest({ query: cartQuerySchema }),
    h(async (req, res) => {
      const q = req.query as unknown as { deliveryMode: DeliveryMode; dropoffPointId?: string };
      res
        .status(200)
        .json(
          serializeCart(
            await orders.getCart(req.principal!.userId, q.deliveryMode, q.dropoffPointId),
          ),
        );
    }),
  );

  router.post(
    '/cart/items',
    auth,
    buyer,
    validateRequest({ body: addCartItemSchema }),
    h(async (req, res) => {
      res.status(200).json(serializeCart(await orders.addItem(req.principal!.userId, req.body)));
    }),
  );

  router.patch(
    '/cart/items/:itemId',
    auth,
    buyer,
    validateRequest({ body: updateCartItemSchema }),
    h(async (req, res) => {
      const cart = await orders.updateItem(
        req.principal!.userId,
        String(req.params.itemId),
        req.body,
      );
      res.status(200).json(serializeCart(cart));
    }),
  );

  router.delete(
    '/cart/items/:itemId',
    auth,
    buyer,
    h(async (req, res) => {
      res
        .status(200)
        .json(
          serializeCart(await orders.removeItem(req.principal!.userId, String(req.params.itemId))),
        );
    }),
  );

  router.delete(
    '/cart',
    auth,
    buyer,
    h(async (req, res) => {
      await orders.clearCart(req.principal!.userId);
      res.status(204).send();
    }),
  );

  // ---- Checkout y pago ----
  router.post(
    '/orders/checkout',
    auth,
    buyer,
    validateRequest({ body: checkoutSchema }),
    h(async (req, res) => {
      const key = readIdempotencyKey(req);
      const result = await orders.checkout(req.principal!.userId, req.body, key);
      if (key) res.setHeader('Idempotent-Replayed', String(result.replayed));
      res.status(result.replayed ? 200 : 201).json(serializeOrder(result.order));
    }),
  );

  router.post(
    '/orders/:id/payments',
    auth,
    buyer,
    validateRequest({ body: paySchema }),
    h(async (req, res) => {
      const order = await orders.pay(
        req.principal!.userId,
        String(req.params.id),
        req.body.paymentToken,
      );
      res.status(200).json(serializeOrder(order));
    }),
  );

  // Webhook de la pasarela: sin JWT, autenticado por firma HMAC del cuerpo crudo.
  router.post(
    '/orders/:id/payment-webhook',
    validateRequest({ body: webhookSchema }),
    h(async (req, res) => {
      const raw = (req as Request & { rawBody?: string }).rawBody ?? '';
      const order = await orders.handleWebhook(
        raw,
        req.header('x-signature'),
        req.body,
        String(req.params.id),
      );
      res.status(200).json({ orderId: order.id, status: order.status });
    }),
  );

  // ---- Consulta ----
  router.get(
    '/orders/me/history',
    auth,
    validateRequest({ query: historyQuerySchema }),
    h(async (req, res) => {
      const q = req.query as unknown as { status?: OrderStatus; page: number; pageSize: number };
      const result = await orders.listHistory(req.principal!.userId, q);
      res.status(200).json({
        items: result.items.map((o) => serializeOrder(o)),
        total: result.total,
        page: q.page,
        pageSize: q.pageSize,
      });
    }),
  );

  router.get(
    '/cafeterias/:cafeteriaId/orders',
    auth,
    requireRoles('ADMIN', 'CAFETERIA_STAFF'),
    validateRequest({ query: cafeteriaOrdersQuerySchema }),
    h(async (req, res) => {
      const statuses = req.query.status as unknown as OrderStatus[];
      const list = await orders.listCafeteriaOrders(
        req.principal!,
        String(req.params.cafeteriaId),
        statuses,
      );
      res.status(200).json({ items: list.map((o) => serializeOrder(o)), total: list.length });
    }),
  );

  router.get(
    '/orders/:id',
    auth,
    h(async (req, res) => {
      const { order, deliveryCode } = await orders.getOrder(req.principal!, String(req.params.id));
      res.status(200).json(serializeOrder(order, deliveryCode));
    }),
  );

  // ---- Preparación, recojo, cancelación ----
  router.patch(
    '/orders/:id/kitchen-status',
    auth,
    requireRoles('ADMIN', 'CAFETERIA_STAFF'),
    validateRequest({ body: kitchenStatusSchema }),
    h(async (req, res) => {
      const order = await orders.updateKitchenStatus(
        req.principal!,
        String(req.params.id),
        req.body.status,
      );
      res.status(200).json(serializeOrder(order));
    }),
  );

  router.post(
    '/orders/:id/pickup-confirmation',
    auth,
    h(async (req, res) => {
      res
        .status(200)
        .json(serializeOrder(await orders.confirmPickup(req.principal!, String(req.params.id))));
    }),
  );

  router.post(
    '/orders/:id/cancel',
    auth,
    validateRequest({ body: cancelSchema }),
    h(async (req, res) => {
      const result = await orders.cancel(req.principal!, String(req.params.id), req.body.reason);
      res.status(200).json({
        order: serializeOrder(result.order),
        refund: result.refund
          ? {
              id: result.refund.id,
              amount: money(result.refund.amountCents),
              status: result.refund.status,
            }
          : null,
      });
    }),
  );

  return router;
}

/** Rutas internas (rol SERVICE). delivery-service valida aquí el OTP de entrega. */
export function createOrderInternalRoutes(params: {
  orders: OrderService;
  authMiddleware: Handler;
}): Router {
  const router = Router();
  router.post(
    '/orders/:id/delivery-code/verify',
    params.authMiddleware,
    requireRoles('SERVICE'),
    validateRequest({ body: verifyCodeSchema }),
    h(async (req, res) => {
      const result = await params.orders.verifyDeliveryCode(String(req.params.id), req.body.code);
      if (result === 'NOT_FOUND') {
        res.status(404).json({
          code: 'ORDER_NOT_FOUND',
          message: 'Pedido sin codigo de entrega.',
          traceId: req.traceId,
        });
        return;
      }
      res.status(200).json({ result });
    }),
  );
  return router;
}
