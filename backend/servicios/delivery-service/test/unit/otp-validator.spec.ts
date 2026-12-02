import { createLogger } from '@ulexpress/shared';
import {
  OtpValidatorWithDevFallback,
  RestOrderOtpValidatorAdapter,
} from '../../src/infrastructure/otp/rest-order-otp-validator.adapter';

describe('OTP validation via order-service with DEV-only fallback', () => {
  const logger = createLogger('otp-test', 'error');
  function restReturning(result: string) {
    const rest = new RestOrderOtpValidatorAdapter('http://order-service.invalid', 'x'.repeat(32));
    jest.spyOn(rest, 'verify').mockResolvedValue(result as never);
    return rest;
  }

  it('real orders are decided by order-service: the static dev OTP does NOT work for them', async () => {
    const v = new OtpValidatorWithDevFallback(restReturning('INVALID'), '482913', logger);
    await expect(v.validateOtp('ord-real', '482913')).resolves.toBe(false);
    const ok = new OtpValidatorWithDevFallback(restReturning('VALID'), '482913', logger);
    await expect(ok.validateOtp('ord-real', '123456')).resolves.toBe(true);
    const locked = new OtpValidatorWithDevFallback(restReturning('LOCKED'), '482913', logger);
    await expect(locked.validateOtp('ord-real', '123456')).resolves.toBe(false);
  });

  it('seeded deliveries without an order use 482913 only when DEV_STATIC_OTP is configured', async () => {
    const dev = new OtpValidatorWithDevFallback(restReturning('NOT_FOUND'), '482913', logger);
    await expect(dev.validateOtp('order-2026-001', '482913')).resolves.toBe(true);
    await expect(dev.validateOtp('order-2026-001', '000000')).resolves.toBe(false);
    const prod = new OtpValidatorWithDevFallback(restReturning('NOT_FOUND'), undefined, logger);
    await expect(prod.validateOtp('order-2026-001', '482913')).resolves.toBe(false);
  });

  it('order-service unreachable -> 503 ORDER_SERVICE_UNAVAILABLE (not counted as a failed attempt)', async () => {
    const rest = new RestOrderOtpValidatorAdapter('http://127.0.0.1:9', 'x'.repeat(32), 500);
    await expect(rest.validateOtp('ord-1', '123456')).rejects.toMatchObject({
      statusCode: 503,
      code: 'ORDER_SERVICE_UNAVAILABLE',
    });
  });

  it('refuses DEV_STATIC_OTP in production', async () => {
    const { loadDeliveryEnv } = await import('../../src/config/env');
    const prev = { ...process.env };
    Object.assign(process.env, {
      NODE_ENV: 'production',
      DEV_STATIC_OTP: '482913',
      JWT_SECRET: 'x'.repeat(32),
    });
    expect(() => loadDeliveryEnv()).toThrow(/prohibido en produccion/);
    process.env = prev;
  });
});
