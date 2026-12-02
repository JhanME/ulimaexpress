import { AppError, signServiceToken } from '@ulexpress/shared';
import { UserDirectoryPort } from '../../domain/ports/repositories';

/** Cliente REST interno hacia user-service (GET /internal/v1/users/:id) con JWT de servicio. */
export class RestUserDirectoryClient implements UserDirectoryPort {
  constructor(
    private readonly baseUrl: string,
    private readonly jwtSecret: string,
    private readonly timeoutMs = 3000,
  ) {}

  async getUser(userId: string) {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/internal/v1/users/${encodeURIComponent(userId)}`, {
        headers: { Authorization: `Bearer ${signServiceToken(this.jwtSecret, 'catalog-service')}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new AppError(503, 'DEPENDENCY_UNAVAILABLE', 'user-service no esta disponible.');
    }
    if (res.status === 404) return null;
    if (!res.ok)
      throw new AppError(503, 'DEPENDENCY_UNAVAILABLE', 'user-service no respondio correctamente.');
    return (await res.json()) as { id: string; roles: string[]; status: string };
  }
}
