import crypto from 'crypto';
import { PaymentChargeResult, PaymentGatewayPort } from '../../domain/ports/repositories';

/**
 * Pasarela FALSA y determinista para desarrollo/pruebas (Fase 3). No integra un proveedor real:
 * esa decisión sigue abierta. Reglas:
 * - paymentToken `tok_declined` -> DECLINED; cualquier otro -> APPROVED.
 * - transactionId = hash(orderId, paymentToken): repetir el mismo cobro produce el mismo
 *   transactionId, lo que ejercita la idempotencia por transacción de RF3.5.
 */
export class FakeDeterministicPaymentGateway implements PaymentGatewayPort {
  readonly provider = 'fake-deterministic';

  async charge(input: {
    orderId: string;
    amountCents: number;
    paymentToken: string;
  }): Promise<PaymentChargeResult> {
    const digest = crypto
      .createHash('sha256')
      .update(`${input.orderId}:${input.paymentToken}`)
      .digest('hex')
      .slice(0, 24);
    return {
      transactionId: `fake-txn-${digest}`,
      status: input.paymentToken === 'tok_declined' ? 'DECLINED' : 'APPROVED',
      amountCents: input.amountCents,
    };
  }
}

/** Firma HMAC-SHA256 (hex) del cuerpo crudo del webhook de pago. */
export function signWebhook(rawBody: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function verifyWebhookSignature(
  rawBody: string,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(signWebhook(rawBody, secret), 'hex');
  const given = Buffer.from(signature, 'hex');
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}
