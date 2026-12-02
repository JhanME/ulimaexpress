import crypto from 'crypto';
import { PasswordHasher } from '../../domain/ports/security';

export class ScryptPasswordHasher implements PasswordHasher {
  async hash(plainText: string): Promise<string> {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(plainText, salt, 64, (err, key) => {
        if (err) reject(err);
        else resolve(key);
      });
    });
    return `${salt}:${derived.toString('hex')}`;
  }

  async verify(plainText: string, storedHash: string): Promise<boolean> {
    const [salt, expectedHex] = storedHash.split(':');
    if (!salt || !expectedHex) return false;

    const derived = await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(plainText, salt, 64, (err, key) => {
        if (err) reject(err);
        else resolve(key);
      });
    });

    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  }
}
