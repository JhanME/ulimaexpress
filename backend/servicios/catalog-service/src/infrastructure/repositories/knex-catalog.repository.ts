import { Knex } from 'knex';
import { insertOutboxEvent, NotFoundError } from '@ulexpress/shared';
import {
  Cafeteria,
  CafeteriaStatus,
  Category,
  OpeningHours,
  Place,
  Product,
  ProductAvailability,
} from '../../domain/entities/catalog.entity';
import {
  CafeteriaRepository,
  CategoryRepository,
  ProductRepository,
} from '../../domain/ports/repositories';

const PRODUCER = 'catalog-service';
type Row = Record<string, unknown>;

function toDate(val: unknown): Date {
  return val instanceof Date ? val : new Date(String(val));
}

function parseJson<T>(val: unknown): T {
  return (typeof val === 'string' ? JSON.parse(val) : val) as T;
}

function mapCafeteria(row: Row): Cafeteria {
  return {
    id: String(row.id),
    name: String(row.name),
    location: parseJson<Place>(row.location),
    openingHours: { opensAt: String(row.opens_at), closesAt: String(row.closes_at) },
    status: row.status as CafeteriaStatus,
    managerUserId: row.manager_user_id ? String(row.manager_user_id) : null,
    updatedAt: toDate(row.updated_at),
  };
}

function mapCategory(row: Row): Category {
  return {
    id: String(row.id),
    cafeteriaId: String(row.cafeteria_id),
    name: String(row.name),
    sortOrder: Number(row.sort_order),
    active: Boolean(row.active),
  };
}

function mapProduct(row: Row): Product {
  return {
    id: String(row.id),
    cafeteriaId: String(row.cafeteria_id),
    categoryId: String(row.category_id),
    name: String(row.name),
    description: String(row.description ?? ''),
    imageUrl: row.image_url ? String(row.image_url) : null,
    priceCents: Number(row.price_cents),
    availability: row.availability as ProductAvailability,
    updatedAt: toDate(row.updated_at),
  };
}

async function audit(
  trx: Knex.Transaction,
  actorId: string,
  entityType: string,
  entityId: string,
  action: string,
  metadata?: Record<string, unknown>,
) {
  await trx('audit_logs').insert({
    actor_id: actorId,
    entity_type: entityType,
    entity_id: entityId,
    action,
    metadata: metadata ? JSON.stringify(metadata) : null,
  });
}

export class KnexCafeteriaRepository implements CafeteriaRepository {
  constructor(private readonly db: Knex) {}

  async list(filter: { building?: string; includeDisabled: boolean }): Promise<Cafeteria[]> {
    const q = this.db('cafeterias').orderBy('name');
    if (!filter.includeDisabled) q.where({ status: 'HABILITADA' });
    if (filter.building) q.whereILike('building', filter.building);
    return (await q).map(mapCafeteria);
  }

  async findById(id: string): Promise<Cafeteria | null> {
    const row = await this.db('cafeterias').where({ id }).first();
    return row ? mapCafeteria(row) : null;
  }

  async findByIds(ids: string[]): Promise<Cafeteria[]> {
    if (ids.length === 0) return [];
    return (await this.db('cafeterias').whereIn('id', ids)).map(mapCafeteria);
  }

  async create(input: Omit<Cafeteria, 'updatedAt'>, actorId: string): Promise<Cafeteria> {
    return this.db.transaction(async (trx) => {
      const [row] = await trx('cafeterias')
        .insert({
          id: input.id,
          name: input.name,
          location: JSON.stringify(input.location),
          building: input.location.building,
          opens_at: input.openingHours.opensAt,
          closes_at: input.openingHours.closesAt,
          status: input.status,
          manager_user_id: input.managerUserId,
        })
        .returning('*');
      await audit(trx, actorId, 'CAFETERIA', input.id, 'CAFETERIA_CREATED');
      await insertOutboxEvent(trx, {
        eventType: 'catalog.cafeteria_created',
        producer: PRODUCER,
        payload: { cafeteriaId: input.id, status: input.status },
      });
      return mapCafeteria(row);
    });
  }

  async update(
    id: string,
    patch: Partial<{
      name: string;
      location: Place;
      openingHours: OpeningHours;
      status: CafeteriaStatus;
    }>,
    actorId: string,
  ): Promise<Cafeteria> {
    return this.db.transaction(async (trx) => {
      const changes: Row = { updated_at: new Date() };
      if (patch.name !== undefined) changes.name = patch.name;
      if (patch.location !== undefined) {
        changes.location = JSON.stringify(patch.location);
        changes.building = patch.location.building;
      }
      if (patch.openingHours !== undefined) {
        changes.opens_at = patch.openingHours.opensAt;
        changes.closes_at = patch.openingHours.closesAt;
      }
      if (patch.status !== undefined) changes.status = patch.status;
      const [row] = await trx('cafeterias').where({ id }).update(changes).returning('*');
      if (!row) throw new NotFoundError('No se encontro la cafeteria.', 'CAFETERIA_NOT_FOUND');
      await audit(trx, actorId, 'CAFETERIA', id, 'CAFETERIA_UPDATED', {
        fields: Object.keys(patch),
      });
      if (patch.status !== undefined) {
        await insertOutboxEvent(trx, {
          eventType: 'catalog.cafeteria_status_changed',
          producer: PRODUCER,
          payload: { cafeteriaId: id, status: patch.status },
        });
      }
      return mapCafeteria(row);
    });
  }

  async assignManager(
    id: string,
    managerUserId: string,
    actorId: string,
    reason?: string,
  ): Promise<Cafeteria> {
    return this.db.transaction(async (trx) => {
      const existing = await trx('cafeterias').where({ id }).forUpdate().first();
      if (!existing) throw new NotFoundError('No se encontro la cafeteria.', 'CAFETERIA_NOT_FOUND');
      const [row] = await trx('cafeterias')
        .where({ id })
        .update({ manager_user_id: managerUserId, updated_at: new Date() })
        .returning('*');
      await audit(trx, actorId, 'CAFETERIA', id, 'CAFETERIA_MANAGER_ASSIGNED', {
        previousManagerUserId: existing.manager_user_id,
        managerUserId,
        reason,
      });
      return mapCafeteria(row);
    });
  }
}

export class KnexCategoryRepository implements CategoryRepository {
  constructor(private readonly db: Knex) {}

  async listByCafeteria(cafeteriaId: string, includeInactive: boolean): Promise<Category[]> {
    const q = this.db('categories')
      .where({ cafeteria_id: cafeteriaId })
      .orderBy(['sort_order', 'name']);
    if (!includeInactive) q.andWhere({ active: true });
    return (await q).map(mapCategory);
  }

  async findById(id: string): Promise<Category | null> {
    const row = await this.db('categories').where({ id }).first();
    return row ? mapCategory(row) : null;
  }

  async findByIds(ids: string[]): Promise<Category[]> {
    if (ids.length === 0) return [];
    return (await this.db('categories').whereIn('id', ids)).map(mapCategory);
  }

  async create(input: Category, actorId: string): Promise<Category> {
    return this.db.transaction(async (trx) => {
      const [row] = await trx('categories')
        .insert({
          id: input.id,
          cafeteria_id: input.cafeteriaId,
          name: input.name,
          sort_order: input.sortOrder,
          active: input.active,
        })
        .returning('*');
      await audit(trx, actorId, 'CATEGORY', input.id, 'CATEGORY_CREATED');
      return mapCategory(row);
    });
  }

  async update(
    id: string,
    patch: Partial<{ name: string; sortOrder: number; active: boolean }>,
    actorId: string,
  ): Promise<Category> {
    return this.db.transaction(async (trx) => {
      const changes: Row = { updated_at: new Date() };
      if (patch.name !== undefined) changes.name = patch.name;
      if (patch.sortOrder !== undefined) changes.sort_order = patch.sortOrder;
      if (patch.active !== undefined) changes.active = patch.active;
      const [row] = await trx('categories').where({ id }).update(changes).returning('*');
      if (!row) throw new NotFoundError('No se encontro la categoria.', 'CATEGORY_NOT_FOUND');
      await audit(trx, actorId, 'CATEGORY', id, 'CATEGORY_UPDATED', { ...patch });
      return mapCategory(row);
    });
  }
}

export class KnexProductRepository implements ProductRepository {
  constructor(private readonly db: Knex) {}

  async listByCafeteria(cafeteriaId: string, categoryId?: string): Promise<Product[]> {
    const q = this.db('products').where({ cafeteria_id: cafeteriaId }).orderBy('name');
    if (categoryId) q.andWhere({ category_id: categoryId });
    return (await q).map(mapProduct);
  }

  async findById(id: string): Promise<Product | null> {
    const row = await this.db('products').where({ id }).first();
    return row ? mapProduct(row) : null;
  }

  async findByIds(ids: string[]): Promise<Product[]> {
    if (ids.length === 0) return [];
    return (await this.db('products').whereIn('id', ids)).map(mapProduct);
  }

  async create(input: Omit<Product, 'updatedAt'>, actorId: string): Promise<Product> {
    return this.db.transaction(async (trx) => {
      const [row] = await trx('products')
        .insert({
          id: input.id,
          cafeteria_id: input.cafeteriaId,
          category_id: input.categoryId,
          name: input.name,
          description: input.description,
          image_url: input.imageUrl,
          price_cents: input.priceCents,
          availability: input.availability,
        })
        .returning('*');
      await audit(trx, actorId, 'PRODUCT', input.id, 'PRODUCT_CREATED', {
        priceCents: input.priceCents,
      });
      return mapProduct(row);
    });
  }

  async updateInfo(
    id: string,
    patch: Partial<{
      name: string;
      description: string;
      categoryId: string;
      imageUrl: string | null;
    }>,
    actorId: string,
  ): Promise<Product> {
    return this.db.transaction(async (trx) => {
      const changes: Row = { updated_at: new Date() };
      if (patch.name !== undefined) changes.name = patch.name;
      if (patch.description !== undefined) changes.description = patch.description;
      if (patch.categoryId !== undefined) changes.category_id = patch.categoryId;
      if (patch.imageUrl !== undefined) changes.image_url = patch.imageUrl;
      const [row] = await trx('products').where({ id }).update(changes).returning('*');
      if (!row) throw new NotFoundError('No se encontro el producto.', 'PRODUCT_NOT_FOUND');
      await audit(trx, actorId, 'PRODUCT', id, 'PRODUCT_UPDATED', { fields: Object.keys(patch) });
      return mapProduct(row);
    });
  }

  async updatePrice(id: string, priceCents: number, actorId: string): Promise<Product> {
    return this.db.transaction(async (trx) => {
      const existing = await trx('products').where({ id }).forUpdate().first();
      if (!existing) throw new NotFoundError('No se encontro el producto.', 'PRODUCT_NOT_FOUND');
      const now = new Date();
      const [row] = await trx('products')
        .where({ id })
        .update({ price_cents: priceCents, updated_at: now })
        .returning('*');
      await trx('product_price_history').insert({
        product_id: id,
        old_price_cents: existing.price_cents,
        new_price_cents: priceCents,
        changed_by: actorId,
        changed_at: now,
      });
      await audit(trx, actorId, 'PRODUCT', id, 'PRODUCT_PRICE_UPDATED', {
        oldPriceCents: existing.price_cents,
        newPriceCents: priceCents,
      });
      await insertOutboxEvent(trx, {
        eventType: 'catalog.product_price_changed',
        producer: PRODUCER,
        payload: {
          productId: id,
          cafeteriaId: existing.cafeteria_id,
          oldPriceCents: existing.price_cents,
          newPriceCents: priceCents,
          changedAt: now.toISOString(),
        },
      });
      return mapProduct(row);
    });
  }

  async setAvailability(
    id: string,
    availability: ProductAvailability,
    actorId: string,
  ): Promise<Product> {
    return this.db.transaction(async (trx) => {
      const [row] = await trx('products')
        .where({ id })
        .update({ availability, updated_at: new Date() })
        .returning('*');
      if (!row) throw new NotFoundError('No se encontro el producto.', 'PRODUCT_NOT_FOUND');
      await audit(trx, actorId, 'PRODUCT', id, 'PRODUCT_AVAILABILITY_UPDATED', { availability });
      await insertOutboxEvent(trx, {
        eventType: 'catalog.product_availability_changed',
        producer: PRODUCER,
        payload: { productId: id, cafeteriaId: row.cafeteria_id, availability },
      });
      return mapProduct(row);
    });
  }

  async priceHistory(id: string) {
    const rows = await this.db('product_price_history')
      .where({ product_id: id })
      .orderBy('changed_at', 'desc');
    return rows.map((r) => ({
      oldPriceCents: Number(r.old_price_cents),
      newPriceCents: Number(r.new_price_cents),
      changedBy: String(r.changed_by),
      changedAt: toDate(r.changed_at),
    }));
  }
}
