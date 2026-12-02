import {
  canTransition,
  computeBreakdown,
  DEFAULT_FEE_POLICY,
  deliveryFeeCents,
  distanceMeters,
  kitchenTransitionError,
} from '../../src/domain/entities/order.entity';
import { DeliveryCodeCipher } from '../../src/infrastructure/security/delivery-code';
import {
  FakeDeterministicPaymentGateway,
  signWebhook,
  verifyWebhookSignature,
} from '../../src/infrastructure/payment/fake-payment-gateway';

describe('order pricing (RF3.3) — server-side, integer cents', () => {
  it('PICK-UP has no delivery fee; service fee applies', () => {
    const b = computeBreakdown(
      [
        { unitPriceCents: 450, quantity: 2 },
        { unitPriceCents: 850, quantity: 1 },
      ],
      'PICK-UP',
      null,
      DEFAULT_FEE_POLICY,
    );
    expect(b).toEqual({
      subtotalCents: 1750,
      deliveryFeeCents: 0,
      serviceFeeCents: 50,
      totalCents: 1800,
    });
  });

  it('DELIVERY fee grows by 100 m blocks over the base distance and is capped', () => {
    expect(deliveryFeeCents('DELIVERY', 150, DEFAULT_FEE_POLICY)).toBe(300);
    expect(deliveryFeeCents('DELIVERY', 300, DEFAULT_FEE_POLICY)).toBe(300);
    expect(deliveryFeeCents('DELIVERY', 301, DEFAULT_FEE_POLICY)).toBe(350);
    expect(deliveryFeeCents('DELIVERY', 520, DEFAULT_FEE_POLICY)).toBe(450); // 220 m extra -> 3 bloques
    expect(deliveryFeeCents('DELIVERY', 5000, DEFAULT_FEE_POLICY)).toBe(700);
  });

  it('rejects non-integer money or quantities', () => {
    expect(() =>
      computeBreakdown([{ unitPriceCents: 4.5, quantity: 1 }], 'PICK-UP', null, DEFAULT_FEE_POLICY),
    ).toThrow();
    expect(() =>
      computeBreakdown([{ unitPriceCents: 450, quantity: 0 }], 'PICK-UP', null, DEFAULT_FEE_POLICY),
    ).toThrow();
  });

  it('computes campus distances (haversine)', () => {
    const cafeteria = { label: 'C', building: 'F', latitude: -12.08473, longitude: -76.97141 };
    const pabellonV = { label: 'V', building: 'V', latitude: -12.08591, longitude: -76.97031 };
    const d = distanceMeters(cafeteria, pabellonV);
    expect(d).toBeGreaterThan(150);
    expect(d).toBeLessThan(200);
  });
});

describe('order state machine (RF3.7, RF3.11)', () => {
  it('allows only documented transitions', () => {
    expect(canTransition('PENDIENTE_PAGO', 'PAGADO')).toBe(true);
    expect(canTransition('PENDIENTE_PAGO', 'EN_PREPARACION')).toBe(false);
    expect(canTransition('COMPLETADO', 'CANCELADO')).toBe(false);
    expect(canTransition('LISTO_PARA_REPARTO', 'COMPLETADO')).toBe(true);
  });

  it('kitchen transitions respect the delivery mode', () => {
    expect(
      kitchenTransitionError({ status: 'PAGADO', deliveryMode: 'DELIVERY' }, 'EN_PREPARACION'),
    ).toBeNull();
    expect(
      kitchenTransitionError(
        { status: 'EN_PREPARACION', deliveryMode: 'DELIVERY' },
        'LISTO_PARA_RECOJO',
      ),
    ).toMatch(/PICK-UP/);
    expect(
      kitchenTransitionError(
        { status: 'EN_PREPARACION', deliveryMode: 'PICK-UP' },
        'LISTO_PARA_REPARTO',
      ),
    ).toMatch(/DELIVERY/);
    expect(
      kitchenTransitionError(
        { status: 'PENDIENTE_PAGO', deliveryMode: 'PICK-UP' },
        'EN_PREPARACION',
      ),
    ).toMatch(/No se puede/);
  });
});

describe('delivery code (RF3.6) and payment adapters (RF3.5)', () => {
  const cipher = new DeliveryCodeCipher('unit-test-otp-encryption-key-32-characters!');

  it('generates a random 6-digit code, verifies by salted hash and decrypts for the buyer', () => {
    const g = cipher.generate();
    expect(g.code).toMatch(/^[0-9]{6}$/);
    expect(g.hash).not.toContain(g.code);
    expect(DeliveryCodeCipher.matches(g.code, g.hash, g.salt)).toBe(true);
    const wrong = g.code === '000000' ? '000001' : '000000';
    expect(DeliveryCodeCipher.matches(wrong, g.hash, g.salt)).toBe(false);
    expect(cipher.decrypt(g.ciphertext)).toBe(g.code);
    expect(() =>
      new DeliveryCodeCipher('another-key-of-at-least-32-characters!!').decrypt(g.ciphertext),
    ).toThrow();
  });

  it('codes are not the dev static OTP by construction (random per order)', () => {
    const codes = new Set(Array.from({ length: 50 }, () => cipher.generate().code));
    expect(codes.size).toBeGreaterThan(45);
  });

  it('fake gateway is deterministic and supports declines', async () => {
    const gw = new FakeDeterministicPaymentGateway();
    const a = await gw.charge({ orderId: 'ord-1', amountCents: 1800, paymentToken: 'tok_visa' });
    const b = await gw.charge({ orderId: 'ord-1', amountCents: 1800, paymentToken: 'tok_visa' });
    expect(a.transactionId).toBe(b.transactionId);
    expect(a.status).toBe('APPROVED');
    expect(
      (await gw.charge({ orderId: 'ord-1', amountCents: 1800, paymentToken: 'tok_declined' }))
        .status,
    ).toBe('DECLINED');
  });

  it('webhook HMAC signature verification', () => {
    const body = JSON.stringify({
      orderId: 'ord-1',
      transactionId: 'txn-123456',
      amountCents: 1800,
      status: 'APPROVED',
    });
    const sig = signWebhook(body, 'webhook-secret-123456');
    expect(verifyWebhookSignature(body, sig, 'webhook-secret-123456')).toBe(true);
    expect(verifyWebhookSignature(body + ' ', sig, 'webhook-secret-123456')).toBe(false);
    expect(verifyWebhookSignature(body, undefined, 'webhook-secret-123456')).toBe(false);
    expect(verifyWebhookSignature(body, 'zz', 'webhook-secret-123456')).toBe(false);
  });
});
