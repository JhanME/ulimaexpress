import {
  Cafeteria,
  CafeteriaStatus,
  Category,
  OpeningHours,
  Place,
  Product,
  ProductAvailability,
} from '../entities/catalog.entity';

export interface CafeteriaRepository {
  list(filter: { building?: string; includeDisabled: boolean }): Promise<Cafeteria[]>;
  findById(id: string): Promise<Cafeteria | null>;
  findByIds(ids: string[]): Promise<Cafeteria[]>;
  create(input: Omit<Cafeteria, 'updatedAt'>, actorId: string): Promise<Cafeteria>;
  update(
    id: string,
    patch: Partial<{
      name: string;
      location: Place;
      openingHours: OpeningHours;
      status: CafeteriaStatus;
    }>,
    actorId: string,
  ): Promise<Cafeteria>;
  assignManager(
    id: string,
    managerUserId: string,
    actorId: string,
    reason?: string,
  ): Promise<Cafeteria>;
}

export interface CategoryRepository {
  listByCafeteria(cafeteriaId: string, includeInactive: boolean): Promise<Category[]>;
  findById(id: string): Promise<Category | null>;
  findByIds(ids: string[]): Promise<Category[]>;
  create(input: Category, actorId: string): Promise<Category>;
  update(
    id: string,
    patch: Partial<{ name: string; sortOrder: number; active: boolean }>,
    actorId: string,
  ): Promise<Category>;
}

export interface ProductRepository {
  listByCafeteria(cafeteriaId: string, categoryId?: string): Promise<Product[]>;
  findById(id: string): Promise<Product | null>;
  findByIds(ids: string[]): Promise<Product[]>;
  create(input: Omit<Product, 'updatedAt'>, actorId: string): Promise<Product>;
  updateInfo(
    id: string,
    patch: Partial<{
      name: string;
      description: string;
      categoryId: string;
      imageUrl: string | null;
    }>,
    actorId: string,
  ): Promise<Product>;
  /** Actualiza el precio con historial, auditoría y evento outbox en una transacción. */
  updatePrice(id: string, priceCents: number, actorId: string): Promise<Product>;
  setAvailability(id: string, availability: ProductAvailability, actorId: string): Promise<Product>;
  priceHistory(
    id: string,
  ): Promise<
    Array<{ oldPriceCents: number; newPriceCents: number; changedBy: string; changedAt: Date }>
  >;
}

/** Consulta mínima a user-service para validar al encargado asignado (RF2.11). */
export interface UserDirectoryPort {
  getUser(userId: string): Promise<{ id: string; roles: string[]; status: string } | null>;
}
