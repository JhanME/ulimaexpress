import { AuthenticatedPrincipal } from '@ulexpress/shared';
import { CatalogService } from '../../src/application/services/catalog.service';
import {
  Cafeteria,
  Category,
  isSellable,
  isWithinOpeningHours,
  Product,
} from '../../src/domain/entities/catalog.entity';
import {
  CafeteriaRepository,
  CategoryRepository,
  ProductRepository,
  UserDirectoryPort,
} from '../../src/domain/ports/repositories';

const place = { label: 'Central', building: 'F', latitude: -12.08, longitude: -76.97 };

describe('catalog domain rules', () => {
  it('evaluates opening hours including 24h and overnight ranges', () => {
    expect(isWithinOpeningHours({ opensAt: '07:00', closesAt: '20:00' }, '12:30')).toBe(true);
    expect(isWithinOpeningHours({ opensAt: '07:00', closesAt: '20:00' }, '20:00')).toBe(false);
    expect(isWithinOpeningHours({ opensAt: '00:00', closesAt: '00:00' }, '03:10')).toBe(true);
    expect(isWithinOpeningHours({ opensAt: '22:00', closesAt: '02:00' }, '23:30')).toBe(true);
    expect(isWithinOpeningHours({ opensAt: '22:00', closesAt: '02:00' }, '03:00')).toBe(false);
  });

  it('a product is sellable only if available, category active and cafeteria enabled', () => {
    const cafeteria: Cafeteria = {
      id: 'c',
      name: 'C',
      location: place,
      openingHours: { opensAt: '00:00', closesAt: '00:00' },
      status: 'HABILITADA',
      managerUserId: null,
      updatedAt: new Date(),
    };
    const category: Category = { id: 'k', cafeteriaId: 'c', name: 'K', sortOrder: 0, active: true };
    const product: Product = {
      id: 'p',
      cafeteriaId: 'c',
      categoryId: 'k',
      name: 'P',
      description: '',
      imageUrl: null,
      priceCents: 500,
      availability: 'DISPONIBLE',
      updatedAt: new Date(),
    };
    expect(isSellable(product, category, cafeteria)).toBe(true);
    expect(isSellable({ ...product, availability: 'NO_DISPONIBLE' }, category, cafeteria)).toBe(
      false,
    );
    expect(isSellable(product, { ...category, active: false }, cafeteria)).toBe(false);
    expect(isSellable(product, category, { ...cafeteria, status: 'DESHABILITADA' })).toBe(false);
  });
});

describe('CatalogService authorization (anti-BOLA) and validation', () => {
  const cafeterias = new Map<string, Cafeteria>();
  const categories = new Map<string, Category>();
  const products = new Map<string, Product>();
  const prices: number[] = [];

  const cafRepo: CafeteriaRepository = {
    async list() {
      return [...cafeterias.values()];
    },
    async findById(id) {
      return cafeterias.get(id) ?? null;
    },
    async findByIds(ids) {
      return ids.map((i) => cafeterias.get(i)).filter((c): c is Cafeteria => Boolean(c));
    },
    async create(c) {
      const created = { ...c, updatedAt: new Date() };
      cafeterias.set(c.id, created);
      return created;
    },
    async update(id, patch) {
      const c = { ...cafeterias.get(id)!, ...patch };
      cafeterias.set(id, c);
      return c;
    },
    async assignManager(id, managerUserId) {
      const c = { ...cafeterias.get(id)!, managerUserId };
      cafeterias.set(id, c);
      return c;
    },
  };
  const catRepo: CategoryRepository = {
    async listByCafeteria(cid) {
      return [...categories.values()].filter((c) => c.cafeteriaId === cid);
    },
    async findById(id) {
      return categories.get(id) ?? null;
    },
    async findByIds(ids) {
      return ids.map((i) => categories.get(i)).filter((c): c is Category => Boolean(c));
    },
    async create(c) {
      categories.set(c.id, c);
      return c;
    },
    async update(id, patch) {
      const c = { ...categories.get(id)!, ...patch };
      categories.set(id, c);
      return c;
    },
  };
  const prodRepo: ProductRepository = {
    async listByCafeteria(cid) {
      return [...products.values()].filter((p) => p.cafeteriaId === cid);
    },
    async findById(id) {
      return products.get(id) ?? null;
    },
    async findByIds(ids) {
      return ids.map((i) => products.get(i)).filter((p): p is Product => Boolean(p));
    },
    async create(p) {
      const created = { ...p, updatedAt: new Date() };
      products.set(p.id, created);
      return created;
    },
    async updateInfo(id, patch) {
      const p = { ...products.get(id)!, ...patch };
      products.set(id, p);
      return p;
    },
    async updatePrice(id, priceCents) {
      prices.push(priceCents);
      const p = { ...products.get(id)!, priceCents };
      products.set(id, p);
      return p;
    },
    async setAvailability(id, availability) {
      const p = { ...products.get(id)!, availability };
      products.set(id, p);
      return p;
    },
    async priceHistory() {
      return [];
    },
  };
  const users: UserDirectoryPort = {
    async getUser(id) {
      if (id === 'usr-staff-001') return { id, roles: ['CAFETERIA_STAFF'], status: 'ACTIVO' };
      if (id === 'usr-buyer-001') return { id, roles: ['STUDENT'], status: 'ACTIVO' };
      return null;
    },
  };

  const service = new CatalogService(cafRepo, catRepo, prodRepo, users, 'America/Lima');
  const admin: AuthenticatedPrincipal = { userId: 'usr-admin-001', jti: 'j', roles: ['ADMIN'] };
  const staffA: AuthenticatedPrincipal = {
    userId: 'usr-staff-001',
    jti: 'j',
    roles: ['CAFETERIA_STAFF'],
  };
  const staffB: AuthenticatedPrincipal = {
    userId: 'usr-staff-999',
    jti: 'j',
    roles: ['CAFETERIA_STAFF'],
  };
  const student: AuthenticatedPrincipal = { userId: 'usr-buyer-001', jti: 'j', roles: ['STUDENT'] };

  beforeEach(() => {
    cafeterias.clear();
    categories.clear();
    products.clear();
    prices.length = 0;
    cafeterias.set('caf-a', {
      id: 'caf-a',
      name: 'A',
      location: place,
      openingHours: { opensAt: '00:00', closesAt: '00:00' },
      status: 'HABILITADA',
      managerUserId: 'usr-staff-001',
      updatedAt: new Date(),
    });
    categories.set('cat-a', {
      id: 'cat-a',
      cafeteriaId: 'caf-a',
      name: 'Bebidas',
      sortOrder: 1,
      active: true,
    });
    products.set('prd-a', {
      id: 'prd-a',
      cafeteriaId: 'caf-a',
      categoryId: 'cat-a',
      name: 'Cafe',
      description: '',
      imageUrl: null,
      priceCents: 450,
      availability: 'DISPONIBLE',
      updatedAt: new Date(),
    });
  });

  it('assigned manager can update price; manager of another cafeteria gets 403 (anti-BOLA)', async () => {
    await expect(service.updatePrice(staffA, 'prd-a', 500)).resolves.toMatchObject({
      priceCents: 500,
    });
    await expect(service.updatePrice(staffB, 'prd-a', 600)).rejects.toMatchObject({
      statusCode: 403,
      code: 'NOT_CAFETERIA_MANAGER',
    });
    await expect(service.updatePrice(student, 'prd-a', 600)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(prices).toEqual([500]);
  });

  it('rejects unchanged price with 409 PRICE_UNCHANGED', async () => {
    await expect(service.updatePrice(admin, 'prd-a', 450)).rejects.toMatchObject({
      code: 'PRICE_UNCHANGED',
    });
  });

  it('rejects a product whose category belongs to another cafeteria', async () => {
    cafeterias.set('caf-b', { ...cafeterias.get('caf-a')!, id: 'caf-b', managerUserId: null });
    categories.set('cat-b', {
      id: 'cat-b',
      cafeteriaId: 'caf-b',
      name: 'Otra',
      sortOrder: 1,
      active: true,
    });
    await expect(
      service.createProduct(admin, 'caf-a', {
        categoryId: 'cat-b',
        name: 'X',
        description: '',
        priceCents: 100,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('assigning a manager requires CAFETERIA_STAFF role (RF2.11)', async () => {
    await expect(service.assignManager(admin, 'caf-a', 'usr-buyer-001')).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(service.assignManager(admin, 'caf-a', 'usr-staff-001')).resolves.toMatchObject({
      managerUserId: 'usr-staff-001',
    });
  });

  it('disabled cafeterias are hidden from students (404) but visible to admin', async () => {
    cafeterias.set('caf-a', { ...cafeterias.get('caf-a')!, status: 'DESHABILITADA' });
    await expect(service.getCafeteria(student, 'caf-a')).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.getCafeteria(admin, 'caf-a')).resolves.toMatchObject({ isOpenNow: false });
  });

  it('validateBatch reports missing products and non-sellable ones', async () => {
    products.set('prd-off', {
      ...products.get('prd-a')!,
      id: 'prd-off',
      availability: 'NO_DISPONIBLE',
    });
    const r = await service.validateBatch(['prd-a', 'prd-off', 'prd-nope']);
    expect(r.missingProductIds).toEqual(['prd-nope']);
    expect(r.products.find((p) => p.id === 'prd-a')?.sellable).toBe(true);
    expect(r.products.find((p) => p.id === 'prd-off')?.sellable).toBe(false);
    expect(r.cafeterias[0]?.managerUserId).toBe('usr-staff-001');
  });
});
