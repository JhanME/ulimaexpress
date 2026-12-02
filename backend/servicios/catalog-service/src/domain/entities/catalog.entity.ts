export type CafeteriaStatus = 'HABILITADA' | 'DESHABILITADA';
export type ProductAvailability = 'DISPONIBLE' | 'NO_DISPONIBLE';

export interface Place {
  label: string;
  building: string;
  latitude: number;
  longitude: number;
}

export interface OpeningHours {
  /** Hora local HH:mm (zona horaria de la universidad). */
  opensAt: string;
  closesAt: string;
}

export interface Cafeteria {
  id: string;
  name: string;
  location: Place;
  openingHours: OpeningHours;
  status: CafeteriaStatus;
  managerUserId: string | null;
  updatedAt: Date;
}

export interface Category {
  id: string;
  cafeteriaId: string;
  name: string;
  sortOrder: number;
  active: boolean;
}

export interface Product {
  id: string;
  cafeteriaId: string;
  categoryId: string;
  name: string;
  description: string;
  imageUrl: string | null;
  priceCents: number;
  availability: ProductAvailability;
  updatedAt: Date;
}

/** ¿La cafetería atiende ahora? Compara HH:mm local con el horario (soporta cruce de medianoche). */
export function isWithinOpeningHours(hours: OpeningHours, localHHmm: string): boolean {
  const { opensAt, closesAt } = hours;
  if (opensAt === closesAt) return true;
  if (opensAt < closesAt) return localHHmm >= opensAt && localHHmm < closesAt;
  return localHHmm >= opensAt || localHHmm < closesAt;
}

export function localTimeHHmm(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(now);
}

/** Un producto se puede vender si está DISPONIBLE, su categoría activa y su cafetería HABILITADA. */
export function isSellable(
  product: Product,
  category: Category | undefined,
  cafeteria: Cafeteria,
): boolean {
  return (
    product.availability === 'DISPONIBLE' &&
    category !== undefined &&
    category.active &&
    cafeteria.status === 'HABILITADA'
  );
}
