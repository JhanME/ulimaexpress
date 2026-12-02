import crypto from 'crypto';
import {
  AuthenticatedPrincipal,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@ulexpress/shared';
import {
  Cafeteria,
  CafeteriaStatus,
  Category,
  isSellable,
  isWithinOpeningHours,
  localTimeHHmm,
  OpeningHours,
  Place,
  Product,
  ProductAvailability,
} from '../../domain/entities/catalog.entity';
import {
  CafeteriaRepository,
  CategoryRepository,
  ProductRepository,
  UserDirectoryPort,
} from '../../domain/ports/repositories';

export interface CafeteriaView extends Cafeteria {
  isOpenNow: boolean;
}

export interface ValidatedProduct {
  id: string;
  cafeteriaId: string;
  name: string;
  priceCents: number;
  availability: ProductAvailability;
  sellable: boolean;
}

export interface ValidateBatchResult {
  products: ValidatedProduct[];
  missingProductIds: string[];
  cafeterias: Array<{
    id: string;
    name: string;
    status: CafeteriaStatus;
    isOpenNow: boolean;
    location: Place;
    managerUserId: string | null;
  }>;
}

function isAdmin(p: AuthenticatedPrincipal): boolean {
  return p.roles.includes('ADMIN');
}

export class CatalogService {
  constructor(
    private readonly cafeterias: CafeteriaRepository,
    private readonly categories: CategoryRepository,
    private readonly products: ProductRepository,
    private readonly users: UserDirectoryPort,
    private readonly timeZone = 'America/Lima',
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private view(c: Cafeteria): CafeteriaView {
    const local = localTimeHHmm(this.clock(), this.timeZone);
    return {
      ...c,
      isOpenNow: c.status === 'HABILITADA' && isWithinOpeningHours(c.openingHours, local),
    };
  }

  /** Solo ADMIN o el encargado asignado (CAFETERIA_STAFF) pueden modificar la cafetería (anti-BOLA). */
  private assertCanManage(principal: AuthenticatedPrincipal, cafeteria: Cafeteria): void {
    if (isAdmin(principal)) return;
    if (
      principal.roles.includes('CAFETERIA_STAFF') &&
      cafeteria.managerUserId !== null &&
      cafeteria.managerUserId === principal.userId
    ) {
      return;
    }
    throw new ForbiddenError('No administras esta cafeteria.', 'NOT_CAFETERIA_MANAGER');
  }

  private canSeeDisabled(principal: AuthenticatedPrincipal, cafeteria: Cafeteria): boolean {
    return isAdmin(principal) || cafeteria.managerUserId === principal.userId;
  }

  private async requireCafeteria(id: string): Promise<Cafeteria> {
    const cafeteria = await this.cafeterias.findById(id);
    if (!cafeteria) throw new NotFoundError('No se encontro la cafeteria.', 'CAFETERIA_NOT_FOUND');
    return cafeteria;
  }

  private async requireVisibleCafeteria(
    principal: AuthenticatedPrincipal,
    id: string,
  ): Promise<Cafeteria> {
    const cafeteria = await this.requireCafeteria(id);
    if (cafeteria.status !== 'HABILITADA' && !this.canSeeDisabled(principal, cafeteria)) {
      throw new NotFoundError('No se encontro la cafeteria.', 'CAFETERIA_NOT_FOUND');
    }
    return cafeteria;
  }

  private async requireProductForManager(principal: AuthenticatedPrincipal, productId: string) {
    const product = await this.products.findById(productId);
    if (!product) throw new NotFoundError('No se encontro el producto.', 'PRODUCT_NOT_FOUND');
    const cafeteria = await this.requireCafeteria(product.cafeteriaId);
    this.assertCanManage(principal, cafeteria);
    return { product, cafeteria };
  }

  // ---- Cafeterías (RF2.1, RF2.2, RF2.9, RF2.11) ----

  async listCafeterias(
    principal: AuthenticatedPrincipal,
    filter: { building?: string; includeDisabled?: boolean },
  ): Promise<CafeteriaView[]> {
    const includeDisabled = Boolean(filter.includeDisabled) && isAdmin(principal);
    const list = await this.cafeterias.list({ building: filter.building, includeDisabled });
    return list.map((c) => this.view(c));
  }

  async getCafeteria(principal: AuthenticatedPrincipal, id: string): Promise<CafeteriaView> {
    return this.view(await this.requireVisibleCafeteria(principal, id));
  }

  async createCafeteria(
    principal: AuthenticatedPrincipal,
    input: { name: string; location: Place; openingHours: OpeningHours; managerUserId?: string },
  ): Promise<CafeteriaView> {
    if (input.managerUserId) await this.assertValidManager(input.managerUserId);
    const created = await this.cafeterias.create(
      {
        id: `caf-${crypto.randomUUID()}`,
        name: input.name,
        location: input.location,
        openingHours: input.openingHours,
        status: 'HABILITADA',
        managerUserId: input.managerUserId ?? null,
      },
      principal.userId,
    );
    return this.view(created);
  }

  async updateCafeteria(
    principal: AuthenticatedPrincipal,
    id: string,
    patch: Partial<{
      name: string;
      location: Place;
      openingHours: OpeningHours;
      status: CafeteriaStatus;
    }>,
  ): Promise<CafeteriaView> {
    const cafeteria = await this.requireCafeteria(id);
    this.assertCanManage(principal, cafeteria);
    return this.view(await this.cafeterias.update(id, patch, principal.userId));
  }

  private async assertValidManager(userId: string): Promise<void> {
    const user = await this.users.getUser(userId);
    if (!user)
      throw new ValidationError('El usuario encargado no existe.', { managerUserId: userId });
    if (!user.roles.includes('CAFETERIA_STAFF')) {
      throw new ValidationError('El usuario debe tener el rol CAFETERIA_STAFF.', {
        managerUserId: userId,
      });
    }
    if (user.status !== 'ACTIVO') {
      throw new ValidationError('La cuenta del encargado no esta activa.', {
        managerUserId: userId,
      });
    }
  }

  async assignManager(
    principal: AuthenticatedPrincipal,
    id: string,
    managerUserId: string,
    reason?: string,
  ): Promise<CafeteriaView> {
    await this.requireCafeteria(id);
    await this.assertValidManager(managerUserId);
    return this.view(
      await this.cafeterias.assignManager(id, managerUserId, principal.userId, reason),
    );
  }

  // ---- Categorías (RF2.10) ----

  async listCategories(
    principal: AuthenticatedPrincipal,
    cafeteriaId: string,
  ): Promise<Category[]> {
    const cafeteria = await this.requireVisibleCafeteria(principal, cafeteriaId);
    return this.categories.listByCafeteria(cafeteriaId, this.canSeeDisabled(principal, cafeteria));
  }

  async createCategory(
    principal: AuthenticatedPrincipal,
    cafeteriaId: string,
    input: { name: string; sortOrder?: number },
  ): Promise<Category> {
    const cafeteria = await this.requireCafeteria(cafeteriaId);
    this.assertCanManage(principal, cafeteria);
    return this.categories.create(
      {
        id: `cat-${crypto.randomUUID()}`,
        cafeteriaId,
        name: input.name,
        sortOrder: input.sortOrder ?? 0,
        active: true,
      },
      principal.userId,
    );
  }

  async updateCategory(
    principal: AuthenticatedPrincipal,
    categoryId: string,
    patch: Partial<{ name: string; sortOrder: number; active: boolean }>,
  ): Promise<Category> {
    const category = await this.categories.findById(categoryId);
    if (!category) throw new NotFoundError('No se encontro la categoria.', 'CATEGORY_NOT_FOUND');
    this.assertCanManage(principal, await this.requireCafeteria(category.cafeteriaId));
    return this.categories.update(categoryId, patch, principal.userId);
  }

  // ---- Catálogo y productos (RF2.3–RF2.8) ----

  async getCatalog(principal: AuthenticatedPrincipal, cafeteriaId: string, categoryId?: string) {
    const cafeteria = await this.requireVisibleCafeteria(principal, cafeteriaId);
    const manager = this.canSeeDisabled(principal, cafeteria);
    const [categories, products] = await Promise.all([
      this.categories.listByCafeteria(cafeteriaId, manager),
      this.products.listByCafeteria(cafeteriaId, categoryId),
    ]);
    const groups = categories
      .filter((c) => !categoryId || c.id === categoryId)
      .map((category) => ({
        category,
        products: products.filter((p) => p.categoryId === category.id),
      }));
    return { cafeteria: this.view(cafeteria), groups };
  }

  async getProduct(principal: AuthenticatedPrincipal, productId: string) {
    const product = await this.products.findById(productId);
    if (!product) throw new NotFoundError('No se encontro el producto.', 'PRODUCT_NOT_FOUND');
    const cafeteria = await this.requireVisibleCafeteria(principal, product.cafeteriaId);
    const category = await this.categories.findById(product.categoryId);
    return { product, category, sellable: isSellable(product, category ?? undefined, cafeteria) };
  }

  private async assertCategoryOfCafeteria(categoryId: string, cafeteriaId: string): Promise<void> {
    const category = await this.categories.findById(categoryId);
    if (!category || category.cafeteriaId !== cafeteriaId) {
      throw new ValidationError('La categoria no pertenece a esta cafeteria.', { categoryId });
    }
  }

  async createProduct(
    principal: AuthenticatedPrincipal,
    cafeteriaId: string,
    input: {
      categoryId: string;
      name: string;
      description: string;
      imageUrl?: string | null;
      priceCents: number;
      availability?: ProductAvailability;
    },
  ): Promise<Product> {
    const cafeteria = await this.requireCafeteria(cafeteriaId);
    this.assertCanManage(principal, cafeteria);
    await this.assertCategoryOfCafeteria(input.categoryId, cafeteriaId);
    return this.products.create(
      {
        id: `prd-${crypto.randomUUID()}`,
        cafeteriaId,
        categoryId: input.categoryId,
        name: input.name,
        description: input.description,
        imageUrl: input.imageUrl ?? null,
        priceCents: input.priceCents,
        availability: input.availability ?? 'DISPONIBLE',
      },
      principal.userId,
    );
  }

  async updateProductInfo(
    principal: AuthenticatedPrincipal,
    productId: string,
    patch: Partial<{
      name: string;
      description: string;
      categoryId: string;
      imageUrl: string | null;
    }>,
  ): Promise<Product> {
    const { product } = await this.requireProductForManager(principal, productId);
    if (patch.categoryId)
      await this.assertCategoryOfCafeteria(patch.categoryId, product.cafeteriaId);
    return this.products.updateInfo(productId, patch, principal.userId);
  }

  async updatePrice(
    principal: AuthenticatedPrincipal,
    productId: string,
    priceCents: number,
  ): Promise<Product> {
    const { product } = await this.requireProductForManager(principal, productId);
    if (product.priceCents === priceCents) {
      throw new ConflictError('El precio indicado es igual al vigente.', 'PRICE_UNCHANGED');
    }
    return this.products.updatePrice(productId, priceCents, principal.userId);
  }

  async setAvailability(
    principal: AuthenticatedPrincipal,
    productId: string,
    availability: ProductAvailability,
  ): Promise<Product> {
    await this.requireProductForManager(principal, productId);
    return this.products.setAvailability(productId, availability, principal.userId);
  }

  async priceHistory(principal: AuthenticatedPrincipal, productId: string) {
    await this.requireProductForManager(principal, productId);
    return this.products.priceHistory(productId);
  }

  // ---- Interno: validación para order-service (RF3.3/RF3.4) ----

  async getCafeteriaInternal(id: string) {
    const v = this.view(await this.requireCafeteria(id));
    return {
      id: v.id,
      name: v.name,
      status: v.status,
      isOpenNow: v.isOpenNow,
      location: v.location,
      managerUserId: v.managerUserId,
    };
  }

  async validateBatch(productIds: string[]): Promise<ValidateBatchResult> {
    const unique = Array.from(new Set(productIds));
    const products = await this.products.findByIds(unique);
    const found = new Set(products.map((p) => p.id));
    const cafeteriaIds = Array.from(new Set(products.map((p) => p.cafeteriaId)));
    const [cafeterias, categories] = await Promise.all([
      this.cafeterias.findByIds(cafeteriaIds),
      this.categories.findByIds(Array.from(new Set(products.map((p) => p.categoryId)))),
    ]);
    const cafById = new Map(cafeterias.map((c) => [c.id, c]));
    const catById = new Map(categories.map((c) => [c.id, c]));

    return {
      products: products.map((p) => {
        const cafeteria = cafById.get(p.cafeteriaId)!;
        return {
          id: p.id,
          cafeteriaId: p.cafeteriaId,
          name: p.name,
          priceCents: p.priceCents,
          availability: p.availability,
          sellable: isSellable(p, catById.get(p.categoryId), cafeteria),
        };
      }),
      missingProductIds: unique.filter((id) => !found.has(id)),
      cafeterias: cafeterias.map((c) => {
        const v = this.view(c);
        return {
          id: c.id,
          name: c.name,
          status: c.status,
          isOpenNow: v.isOpenNow,
          location: c.location,
          managerUserId: c.managerUserId,
        };
      }),
    };
  }
}
