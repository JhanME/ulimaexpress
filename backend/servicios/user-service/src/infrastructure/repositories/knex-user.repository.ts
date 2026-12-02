import crypto from 'crypto';
import { Knex } from 'knex';
import { insertOutboxEvent } from '@ulexpress/shared';
import {
  AccountStatus,
  AuditLogInput,
  CourierRoleRequest,
  CourierRoleRequestStatus,
  User,
  UserRole,
  UserSession,
  VerificationToken,
} from '../../domain/entities/user.entity';
import {
  AuditRepository,
  SessionRepository,
  UserRepository,
  VerificationTokenRepository,
} from '../../domain/ports/repositories';

interface UserRow {
  id: string;
  full_name: string;
  email: string;
  password_hash: string;
  roles: UserRole[] | string;
  status: AccountStatus;
  created_at: Date;
  updated_at: Date;
}

function mapUserRow(row: UserRow): User {
  const roles = typeof row.roles === 'string' ? (JSON.parse(row.roles) as UserRole[]) : row.roles;
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    passwordHash: row.password_hash,
    roles,
    status: row.status,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

function mapCourierRoleRequest(row: Record<string, unknown>): CourierRoleRequest {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    status: row.status as CourierRoleRequestStatus,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),
    resolvedAt:
      row.resolved_at instanceof Date
        ? row.resolved_at
        : row.resolved_at
          ? new Date(String(row.resolved_at))
          : null,
  };
}

export class KnexUserRepository implements UserRepository {
  constructor(private readonly db: Knex) {}

  async findByEmail(email: string): Promise<User | null> {
    const row = await this.db<UserRow>('users').where({ email }).first();
    return row ? mapUserRow(row) : null;
  }

  async findById(id: string): Promise<User | null> {
    const row = await this.db<UserRow>('users').where({ id }).first();
    return row ? mapUserRow(row) : null;
  }

  async create(user: Omit<User, 'createdAt' | 'updatedAt'>): Promise<User> {
    return this.db.transaction(async (trx) => {
      const [inserted] = await trx<UserRow>('users')
        .insert({
          id: user.id,
          full_name: user.fullName,
          email: user.email,
          password_hash: user.passwordHash,
          roles: JSON.stringify(user.roles),
          status: user.status,
        })
        .returning('*');

      if (!inserted) {
        throw new Error('Failed to create user');
      }

      await insertOutboxEvent(trx, {
        eventType: 'user.registered',
        producer: 'user-service',
        payload: {
          userId: inserted.id,
          roles: user.roles,
          status: inserted.status,
        },
      });

      return mapUserRow(inserted);
    });
  }

  async updateProfile(id: string, fullName: string): Promise<User | null> {
    const [updated] = await this.db<UserRow>('users')
      .where({ id })
      .update({ full_name: fullName, updated_at: new Date() })
      .returning('*');
    return updated ? mapUserRow(updated) : null;
  }

  async updateRoles(id: string, roles: UserRole[], actorId: string): Promise<User | null> {
    return this.db.transaction(async (trx) => {
      const existing = await trx<UserRow>('users').where({ id }).first();
      if (!existing) return null;

      const [updated] = await trx<UserRow>('users')
        .where({ id })
        .update({ roles: JSON.stringify(roles), updated_at: new Date() })
        .returning('*');

      await trx('audit_logs').insert({
        actor_id: actorId,
        target_user_id: id,
        action: 'USER_ROLES_UPDATED',
        metadata: JSON.stringify({ previousRoles: existing.roles, newRoles: roles }),
      });

      await insertOutboxEvent(trx, {
        eventType: 'user.roles_updated',
        producer: 'user-service',
        payload: { userId: id, roles },
      });

      return updated ? mapUserRow(updated) : null;
    });
  }

  async updateStatus(
    id: string,
    status: AccountStatus,
    actorId: string,
    reason?: string,
  ): Promise<User | null> {
    return this.db.transaction(async (trx) => {
      const existing = await trx<UserRow>('users').where({ id }).first();
      if (!existing) return null;

      const [updated] = await trx<UserRow>('users')
        .where({ id })
        .update({ status, updated_at: new Date() })
        .returning('*');

      await trx('audit_logs').insert({
        actor_id: actorId,
        target_user_id: id,
        action: 'USER_STATUS_UPDATED',
        metadata: JSON.stringify({ previousStatus: existing.status, newStatus: status, reason }),
      });

      if (status === 'DESHABILITADO') {
        await trx('sessions')
          .where({ user_id: id })
          .whereNull('revoked_at')
          .update({ revoked_at: new Date() });
      }

      return updated ? mapUserRow(updated) : null;
    });
  }

  async createCourierRoleRequest(userId: string): Promise<{ id: string; status: string }> {
    const id = `crr-${crypto.randomUUID()}`;
    await this.db('courier_role_requests').insert({
      id,
      user_id: userId,
      status: 'PENDING',
    });
    return { id, status: 'PENDING' };
  }

  async findPendingCourierRoleRequest(userId: string): Promise<CourierRoleRequest | null> {
    const row = await this.db('courier_role_requests')
      .where({ user_id: userId, status: 'PENDING' })
      .first();
    return row ? mapCourierRoleRequest(row) : null;
  }

  async listCourierRoleRequests(status?: CourierRoleRequestStatus): Promise<CourierRoleRequest[]> {
    const query = this.db('courier_role_requests').orderBy('created_at', 'asc');
    if (status) query.where({ status });
    const rows = await query;
    return rows.map(mapCourierRoleRequest);
  }

  async setCourierEnabled(id: string, enabled: boolean, actorId: string): Promise<User | null> {
    return this.db.transaction(async (trx) => {
      const existing = await trx<UserRow>('users').where({ id }).first();
      if (!existing) return null;

      const currentRoles =
        typeof existing.roles === 'string'
          ? (JSON.parse(existing.roles) as UserRole[])
          : existing.roles;

      const nextRoles = enabled
        ? Array.from(new Set<UserRole>([...currentRoles, 'COURIER']))
        : currentRoles.filter((r) => r !== 'COURIER');

      const [updated] = await trx<UserRow>('users')
        .where({ id })
        .update({ roles: JSON.stringify(nextRoles), updated_at: new Date() })
        .returning('*');

      await trx('courier_role_requests')
        .where({ user_id: id, status: 'PENDING' })
        .update({
          status: enabled ? 'APPROVED' : 'REJECTED',
          resolved_at: new Date(),
        });

      // Quitar COURIER revoca las sesiones activas: el JWT vigente aún lleva el rol.
      // (Conceder COURIER no revoca: el usuario debe volver a iniciar sesión para obtenerlo.)
      const revokedSessions =
        !enabled && currentRoles.includes('COURIER')
          ? await trx('sessions')
              .where({ user_id: id })
              .whereNull('revoked_at')
              .update({ revoked_at: new Date() })
          : 0;

      await trx('audit_logs').insert({
        actor_id: actorId,
        target_user_id: id,
        action: 'COURIER_ROLE_UPDATED',
        metadata: JSON.stringify({
          enabled,
          previousRoles: currentRoles,
          newRoles: nextRoles,
          revokedSessions,
        }),
      });

      await insertOutboxEvent(trx, {
        eventType: 'user.courier_role_updated',
        producer: 'user-service',
        payload: { userId: id, courierEnabled: enabled, roles: nextRoles },
      });

      return updated ? mapUserRow(updated) : null;
    });
  }
}

export class KnexSessionRepository implements SessionRepository {
  constructor(private readonly db: Knex) {}

  async create(session: Omit<UserSession, 'createdAt' | 'revokedAt'>): Promise<UserSession> {
    const [row] = await this.db('sessions')
      .insert({
        id: session.id,
        jti: session.jti,
        user_id: session.userId,
        expires_at: session.expiresAt,
      })
      .returning('*');

    return {
      id: row.id,
      jti: row.jti,
      userId: row.user_id,
      expiresAt: new Date(row.expires_at),
      revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
      createdAt: new Date(row.created_at),
    };
  }

  async findByJti(jti: string): Promise<UserSession | null> {
    const row = await this.db('sessions').where({ jti }).first();
    if (!row) return null;
    return {
      id: row.id,
      jti: row.jti,
      userId: row.user_id,
      expiresAt: new Date(row.expires_at),
      revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
      createdAt: new Date(row.created_at),
    };
  }

  async revokeByJti(jti: string, userId: string, _actorId: string): Promise<boolean> {
    const updated = await this.db('sessions')
      .where({ jti, user_id: userId })
      .whereNull('revoked_at')
      .update({ revoked_at: new Date() });
    return updated > 0;
  }

  async revokeAllForUser(userId: string, _actorId: string): Promise<number> {
    return this.db('sessions')
      .where({ user_id: userId })
      .whereNull('revoked_at')
      .update({ revoked_at: new Date() });
  }
}

export class KnexVerificationTokenRepository implements VerificationTokenRepository {
  constructor(private readonly db: Knex) {}

  async create(token: Omit<VerificationToken, 'createdAt' | 'usedAt'>): Promise<void> {
    await this.db('verification_tokens').insert({
      id: token.id,
      user_id: token.userId,
      token_hash: token.tokenHash,
      expires_at: token.expiresAt,
    });
  }

  async findValidByTokenHash(tokenHash: string): Promise<VerificationToken | null> {
    const row = await this.db('verification_tokens')
      .where({ token_hash: tokenHash })
      .whereNull('used_at')
      .where('expires_at', '>', new Date())
      .first();

    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      tokenHash: row.token_hash,
      expiresAt: new Date(row.expires_at),
      usedAt: row.used_at ? new Date(row.used_at) : null,
      createdAt: new Date(row.created_at),
    };
  }

  async markUsedAndActivateUser(tokenId: string, userId: string): Promise<void> {
    await this.db.transaction(async (trx) => {
      await trx('verification_tokens').where({ id: tokenId }).update({ used_at: new Date() });
      await trx('users').where({ id: userId }).update({ status: 'ACTIVO', updated_at: new Date() });
    });
  }
}

export class KnexAuditRepository implements AuditRepository {
  constructor(private readonly db: Knex) {}

  async record(entry: AuditLogInput): Promise<void> {
    await this.db('audit_logs').insert({
      actor_id: entry.actorId,
      target_user_id: entry.targetUserId,
      action: entry.action,
      metadata: entry.metadata ? JSON.stringify(entry.metadata) : null,
    });
  }
}
