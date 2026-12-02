/** Dinero siempre en céntimos enteros (PEN). Nunca se usan float para cálculos. */
export interface Money {
  amount: number;
  amountCents: number;
  currency: 'PEN';
}

export function money(cents: number): Money {
  if (!Number.isInteger(cents)) {
    throw new Error('Money must be expressed in integer cents');
  }
  return { amount: Number((cents / 100).toFixed(2)), amountCents: cents, currency: 'PEN' };
}
