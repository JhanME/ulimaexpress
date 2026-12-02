import { NextFunction, Request, Response, Router } from 'express';
import { money, requireRoles, validateRequest } from '@ulexpress/shared';
import { CafeteriaView, CatalogService } from '../../application/services/catalog.service';
import { Category, Product } from '../../domain/entities/catalog.entity';
import {
  assignManagerSchema,
  catalogQuerySchema,
  createCafeteriaSchema,
  createCategorySchema,
  createProductSchema,
  listCafeteriasQuerySchema,
  updateAvailabilitySchema,
  updateCafeteriaSchema,
  updateCategorySchema,
  updatePriceSchema,
  updateProductSchema,
  validateBatchSchema,
} from '../dtos/catalog.dtos';

type Handler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

export function serializeCafeteria(c: CafeteriaView) {
  return {
    id: c.id,
    name: c.name,
    location: c.location,
    openingHours: c.openingHours,
    status: c.status,
    isOpenNow: c.isOpenNow,
    managerUserId: c.managerUserId,
    updatedAt: c.updatedAt.toISOString(),
  };
}

export function serializeCategory(c: Category) {
  return {
    id: c.id,
    cafeteriaId: c.cafeteriaId,
    name: c.name,
    sortOrder: c.sortOrder,
    active: c.active,
  };
}

export function serializeProduct(p: Product) {
  return {
    id: p.id,
    cafeteriaId: p.cafeteriaId,
    categoryId: p.categoryId,
    name: p.name,
    description: p.description,
    imageUrl: p.imageUrl,
    price: money(p.priceCents),
    availability: p.availability,
    updatedAt: p.updatedAt.toISOString(),
  };
}

/** Envuelve un handler async y delega errores al middleware común. */
function h(fn: (req: Request, res: Response) => Promise<void>): Handler {
  return async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (err) {
      next(err);
    }
  };
}

export function createCatalogRoutes(params: {
  catalog: CatalogService;
  authMiddleware: Handler;
}): Router {
  const router = Router();
  const { catalog, authMiddleware: auth } = params;
  const managers = requireRoles('ADMIN', 'CAFETERIA_STAFF');

  // ---- Cafeterías ----
  router.get(
    '/cafeterias',
    auth,
    validateRequest({ query: listCafeteriasQuerySchema }),
    h(async (req, res) => {
      const q = req.query as unknown as { building?: string; includeDisabled?: boolean };
      const list = await catalog.listCafeterias(req.principal!, q);
      res.status(200).json({ items: list.map(serializeCafeteria), total: list.length });
    }),
  );

  router.post(
    '/cafeterias',
    auth,
    requireRoles('ADMIN'),
    validateRequest({ body: createCafeteriaSchema }),
    h(async (req, res) => {
      res
        .status(201)
        .json(serializeCafeteria(await catalog.createCafeteria(req.principal!, req.body)));
    }),
  );

  router.get(
    '/cafeterias/:id',
    auth,
    h(async (req, res) => {
      res
        .status(200)
        .json(
          serializeCafeteria(await catalog.getCafeteria(req.principal!, String(req.params.id))),
        );
    }),
  );

  router.patch(
    '/cafeterias/:id',
    auth,
    managers,
    validateRequest({ body: updateCafeteriaSchema }),
    h(async (req, res) => {
      const updated = await catalog.updateCafeteria(
        req.principal!,
        String(req.params.id),
        req.body,
      );
      res.status(200).json(serializeCafeteria(updated));
    }),
  );

  router.put(
    '/cafeterias/:id/manager',
    auth,
    requireRoles('ADMIN'),
    validateRequest({ body: assignManagerSchema }),
    h(async (req, res) => {
      const updated = await catalog.assignManager(
        req.principal!,
        String(req.params.id),
        req.body.managerUserId,
        req.body.reason,
      );
      res.status(200).json(serializeCafeteria(updated));
    }),
  );

  // ---- Categorías ----
  router.get(
    '/cafeterias/:id/categories',
    auth,
    h(async (req, res) => {
      const list = await catalog.listCategories(req.principal!, String(req.params.id));
      res.status(200).json({ items: list.map(serializeCategory), total: list.length });
    }),
  );

  router.post(
    '/cafeterias/:id/categories',
    auth,
    managers,
    validateRequest({ body: createCategorySchema }),
    h(async (req, res) => {
      const created = await catalog.createCategory(req.principal!, String(req.params.id), req.body);
      res.status(201).json(serializeCategory(created));
    }),
  );

  router.patch(
    '/categories/:categoryId',
    auth,
    managers,
    validateRequest({ body: updateCategorySchema }),
    h(async (req, res) => {
      const updated = await catalog.updateCategory(
        req.principal!,
        String(req.params.categoryId),
        req.body,
      );
      res.status(200).json(serializeCategory(updated));
    }),
  );

  // ---- Catálogo y productos ----
  router.get(
    '/cafeterias/:id/products',
    auth,
    validateRequest({ query: catalogQuerySchema }),
    h(async (req, res) => {
      const result = await catalog.getCatalog(
        req.principal!,
        String(req.params.id),
        req.query.categoryId as string | undefined,
      );
      res.status(200).json({
        cafeteria: serializeCafeteria(result.cafeteria),
        categories: result.groups.map((g) => ({
          ...serializeCategory(g.category),
          products: g.products.map(serializeProduct),
        })),
      });
    }),
  );

  router.post(
    '/cafeterias/:id/products',
    auth,
    managers,
    validateRequest({ body: createProductSchema }),
    h(async (req, res) => {
      const created = await catalog.createProduct(req.principal!, String(req.params.id), req.body);
      res.status(201).json(serializeProduct(created));
    }),
  );

  router.get(
    '/products/:productId',
    auth,
    h(async (req, res) => {
      const r = await catalog.getProduct(req.principal!, String(req.params.productId));
      res.status(200).json({
        ...serializeProduct(r.product),
        category: r.category ? serializeCategory(r.category) : null,
        sellable: r.sellable,
      });
    }),
  );

  router.patch(
    '/products/:productId',
    auth,
    managers,
    validateRequest({ body: updateProductSchema }),
    h(async (req, res) => {
      const updated = await catalog.updateProductInfo(
        req.principal!,
        String(req.params.productId),
        req.body,
      );
      res.status(200).json(serializeProduct(updated));
    }),
  );

  router.patch(
    '/products/:productId/price',
    auth,
    managers,
    validateRequest({ body: updatePriceSchema }),
    h(async (req, res) => {
      const updated = await catalog.updatePrice(
        req.principal!,
        String(req.params.productId),
        req.body.priceCents,
      );
      res.status(200).json(serializeProduct(updated));
    }),
  );

  router.get(
    '/products/:productId/price-history',
    auth,
    managers,
    h(async (req, res) => {
      const items = await catalog.priceHistory(req.principal!, String(req.params.productId));
      res.status(200).json({
        items: items.map((i) => ({
          oldPrice: money(i.oldPriceCents),
          newPrice: money(i.newPriceCents),
          changedBy: i.changedBy,
          changedAt: i.changedAt.toISOString(),
        })),
      });
    }),
  );

  router.patch(
    '/products/:productId/availability',
    auth,
    managers,
    validateRequest({ body: updateAvailabilitySchema }),
    h(async (req, res) => {
      const updated = await catalog.setAvailability(
        req.principal!,
        String(req.params.productId),
        req.body.availability,
      );
      res.status(200).json(serializeProduct(updated));
    }),
  );

  return router;
}

/** Rutas internas servicio-a-servicio (solo rol SERVICE; el gateway no las expone). */
export function createCatalogInternalRoutes(params: {
  catalog: CatalogService;
  authMiddleware: Handler;
}): Router {
  const router = Router();
  router.post(
    '/products/validate-batch',
    params.authMiddleware,
    requireRoles('SERVICE'),
    validateRequest({ body: validateBatchSchema }),
    h(async (req, res) => {
      res.status(200).json(await params.catalog.validateBatch(req.body.productIds));
    }),
  );
  router.get(
    '/cafeterias/:id',
    params.authMiddleware,
    requireRoles('SERVICE'),
    h(async (req, res) => {
      res.status(200).json(await params.catalog.getCafeteriaInternal(String(req.params.id)));
    }),
  );
  return router;
}
