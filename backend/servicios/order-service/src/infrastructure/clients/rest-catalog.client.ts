import { AppError, signServiceToken } from '@ulexpress/shared';
import { CatalogCafeteriaInfo, CatalogPort } from '../../domain/ports/repositories';

/** Cliente REST interno hacia catalog-service con JWT de servicio y timeout. */
export class RestCatalogClient implements CatalogPort {
  constructor(
    private readonly baseUrl: string,
    private readonly jwtSecret: string,
    private readonly timeoutMs = 3000,
  ) {}

  private async call(path: string, init: RequestInit = {}): Promise<Response> {
    try {
      return await fetch(`${this.baseUrl}/internal/v1${path}`, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${signServiceToken(this.jwtSecret, 'order-service')}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new AppError(
        503,
        'CATALOG_UNAVAILABLE',
        'El catalogo no esta disponible. Intenta nuevamente.',
      );
    }
  }

  async validateProducts(productIds: string[]) {
    const res = await this.call('/products/validate-batch', {
      method: 'POST',
      body: JSON.stringify({ productIds }),
    });
    if (!res.ok)
      throw new AppError(503, 'CATALOG_UNAVAILABLE', 'El catalogo no respondio correctamente.');
    return (await res.json()) as Awaited<ReturnType<CatalogPort['validateProducts']>>;
  }

  async getCafeteria(cafeteriaId: string): Promise<CatalogCafeteriaInfo | null> {
    const res = await this.call(`/cafeterias/${encodeURIComponent(cafeteriaId)}`);
    if (res.status === 404) return null;
    if (!res.ok)
      throw new AppError(503, 'CATALOG_UNAVAILABLE', 'El catalogo no respondio correctamente.');
    return (await res.json()) as CatalogCafeteriaInfo;
  }
}
