import { AppError, Logger, signServiceToken } from '@ulexpress/shared';
import { OrderOtpValidatorPort } from '../../domain/ports/repositories';

type VerifyResult =
  'VALID' | 'INVALID' | 'LOCKED' | 'ALREADY_USED' | 'NOT_DELIVERABLE' | 'NOT_FOUND';

/**
 * Adaptador REAL (Fase 3): order-service es la fuente de verdad del OTP (RF3.6).
 * POST /internal/v1/orders/{orderId}/delivery-code/verify con JWT de servicio.
 * Si order-service no responde se devuelve 503 y NO se cuenta como intento fallido.
 */
export class RestOrderOtpValidatorAdapter implements OrderOtpValidatorPort {
  constructor(
    private readonly baseUrl: string,
    private readonly jwtSecret: string,
    private readonly timeoutMs = 3000,
  ) {}

  async verify(orderId: string, code: string): Promise<VerifyResult> {
    let res: Response;
    try {
      res = await fetch(
        `${this.baseUrl}/internal/v1/orders/${encodeURIComponent(orderId)}/delivery-code/verify`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${signServiceToken(this.jwtSecret, 'delivery-service')}`,
          },
          body: JSON.stringify({ code }),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
    } catch {
      throw new AppError(
        503,
        'ORDER_SERVICE_UNAVAILABLE',
        'No se pudo validar el codigo. Intenta nuevamente.',
      );
    }
    if (res.status === 404) return 'NOT_FOUND';
    if (!res.ok) {
      throw new AppError(
        503,
        'ORDER_SERVICE_UNAVAILABLE',
        'No se pudo validar el codigo. Intenta nuevamente.',
      );
    }
    return ((await res.json()) as { result: VerifyResult }).result;
  }

  async validateOtp(orderId: string, code: string): Promise<boolean> {
    return (await this.verify(orderId, code)) === 'VALID';
  }
}

/**
 * Validador con fallback SOLO PARA DESARROLLO.
 * - Pedido real en order-service -> decide order-service (el OTP estático NO sirve).
 * - Pedido inexistente (entregas sembradas de Fase 2, p. ej. order-2026-001) y DEV_STATIC_OTP
 *   configurado -> se compara con el OTP estático de desarrollo (482913).
 * loadDeliveryEnv() prohíbe DEV_STATIC_OTP con NODE_ENV=production.
 */
export class OtpValidatorWithDevFallback implements OrderOtpValidatorPort {
  constructor(
    private readonly rest: RestOrderOtpValidatorAdapter,
    private readonly devStaticOtp: string | undefined,
    private readonly logger: Logger,
  ) {}

  async validateOtp(orderId: string, code: string): Promise<boolean> {
    const result = await this.rest.verify(orderId, code);
    if (result !== 'NOT_FOUND') return result === 'VALID';
    if (!this.devStaticOtp) return false;
    this.logger.warn('DEV ONLY: OTP estatico usado para un pedido sin registro en order-service', {
      orderId,
    });
    return code.trim() === this.devStaticOtp;
  }
}
