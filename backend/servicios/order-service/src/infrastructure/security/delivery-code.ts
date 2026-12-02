import crypto from 'crypto';

/**
 * Código de entrega (OTP) real de 6 dígitos (RF3.6):
 * - se genera con CSPRNG (crypto.randomInt);
 * - se valida contra un hash SHA-256 con sal, en tiempo constante;
 * - se guarda además cifrado (AES-256-GCM) solo para mostrárselo al comprador.
 * Nunca se registra en logs ni se publica en eventos.
 */
export class DeliveryCodeCipher {
  private readonly key: Buffer;

  constructor(secret: string) {
    this.key = crypto.createHash('sha256').update(secret).digest();
  }

  generate(): { code: string; hash: string; salt: string; ciphertext: string } {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const salt = crypto.randomBytes(16).toString('hex');
    return {
      code,
      salt,
      hash: DeliveryCodeCipher.hash(code, salt),
      ciphertext: this.encrypt(code),
    };
  }

  static hash(code: string, salt: string): string {
    return crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');
  }

  static matches(code: string, hash: string, salt: string): boolean {
    const candidate = Buffer.from(DeliveryCodeCipher.hash(code.trim(), salt), 'hex');
    const expected = Buffer.from(hash, 'hex');
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  }

  encrypt(plain: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
  }

  decrypt(payload: string): string {
    const [iv, tag, ct] = payload.split('.').map((p) => Buffer.from(p, 'base64'));
    if (!iv || !tag || !ct) throw new Error('Invalid ciphertext');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  }
}
