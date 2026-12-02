import { OrderOtpValidatorPort } from '../../domain/ports/repositories';

/**
 * SOLO DESARROLLO / PRUEBAS UNITARIAS. OTP estático (482913) sin consultar order-service.
 * En ejecución el servicio usa RestOrderOtpValidatorAdapter (ver rest-order-otp-validator.adapter.ts).
 */
export class DevOtpValidatorAdapter implements OrderOtpValidatorPort {
  constructor(private readonly validCode: string) {}

  async validateOtp(_orderId: string, code: string): Promise<boolean> {
    return code.trim() === this.validCode;
  }
}
