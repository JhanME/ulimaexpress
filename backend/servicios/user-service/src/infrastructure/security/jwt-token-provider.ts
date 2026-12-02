import jwt from 'jsonwebtoken';
import { UserRole } from '../../domain/entities/user.entity';
import { TokenProvider } from '../../domain/ports/security';

export class JwtTokenProvider implements TokenProvider {
  constructor(
    private readonly secret: string,
    private readonly expiresInSeconds: number,
  ) {}

  signAccessToken(payload: {
    userId: string;
    jti: string;
    roles: UserRole[];
    fullName: string;
  }): string {
    return jwt.sign(
      {
        roles: payload.roles,
        fullName: payload.fullName,
      },
      this.secret,
      {
        subject: payload.userId,
        jwtid: payload.jti,
        expiresIn: this.expiresInSeconds,
      },
    );
  }

  getExpiresInSeconds(): number {
    return this.expiresInSeconds;
  }
}
