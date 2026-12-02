import { ConflictError, NotFoundError } from '@ulexpress/shared';
import {
  AccountStatus,
  CourierRoleRequest,
  CourierRoleRequestStatus,
  UserRole,
} from '../../domain/entities/user.entity';
import { AuditRepository, UserRepository } from '../../domain/ports/repositories';

export interface PublicUserProfile {
  id: string;
  fullName: string;
  email: string;
  roles: UserRole[];
  courierEnabled: boolean;
  status: AccountStatus;
}

export class UserService {
  constructor(
    private readonly users: UserRepository,
    private readonly audit: AuditRepository,
  ) {}

  async getProfile(userId: string): Promise<PublicUserProfile> {
    const user = await this.users.findById(userId);
    if (!user) {
      throw new NotFoundError('Usuario no encontrado.');
    }
    return {
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      roles: user.roles,
      courierEnabled: user.roles.includes('COURIER'),
      status: user.status,
    };
  }

  async updateProfile(userId: string, fullName: string): Promise<PublicUserProfile> {
    const updated = await this.users.updateProfile(userId, fullName.trim());
    if (!updated) {
      throw new NotFoundError('Usuario no encontrado.');
    }
    await this.audit.record({
      actorId: userId,
      targetUserId: userId,
      action: 'PROFILE_UPDATED',
    });
    return {
      id: updated.id,
      fullName: updated.fullName,
      email: updated.email,
      roles: updated.roles,
      courierEnabled: updated.roles.includes('COURIER'),
      status: updated.status,
    };
  }

  async requestCourierRole(userId: string): Promise<{ requestId: string; status: string }> {
    const user = await this.users.findById(userId);
    if (!user) {
      throw new NotFoundError('Usuario no encontrado.');
    }
    if (user.roles.includes('COURIER')) {
      throw new ConflictError(
        'Tu cuenta ya tiene habilitado el rol de repartidor.',
        'COURIER_ALREADY_ENABLED',
      );
    }
    // Idempotente: una sola solicitud PENDING por usuario (índice único parcial).
    const pending = await this.users.findPendingCourierRoleRequest(userId);
    if (pending) {
      return { requestId: pending.id, status: pending.status };
    }
    const req = await this.users.createCourierRoleRequest(userId);
    await this.audit.record({
      actorId: userId,
      targetUserId: userId,
      action: 'COURIER_ROLE_REQUESTED',
    });
    return { requestId: req.id, status: req.status };
  }

  async listCourierRoleRequests(
    status?: CourierRoleRequestStatus,
  ): Promise<{ items: CourierRoleRequest[]; total: number }> {
    const items = await this.users.listCourierRoleRequests(status);
    return { items, total: items.length };
  }

  async updateUserRoles(
    targetUserId: string,
    roles: UserRole[],
    actorId: string,
  ): Promise<PublicUserProfile> {
    const updated = await this.users.updateRoles(targetUserId, roles, actorId);
    if (!updated) {
      throw new NotFoundError('Usuario no encontrado.');
    }
    return {
      id: updated.id,
      fullName: updated.fullName,
      email: updated.email,
      roles: updated.roles,
      courierEnabled: updated.roles.includes('COURIER'),
      status: updated.status,
    };
  }

  async updateUserStatus(
    targetUserId: string,
    status: AccountStatus,
    actorId: string,
    reason?: string,
  ): Promise<PublicUserProfile> {
    const updated = await this.users.updateStatus(targetUserId, status, actorId, reason);
    if (!updated) {
      throw new NotFoundError('Usuario no encontrado.');
    }
    return {
      id: updated.id,
      fullName: updated.fullName,
      email: updated.email,
      roles: updated.roles,
      courierEnabled: updated.roles.includes('COURIER'),
      status: updated.status,
    };
  }

  async setCourierEnabled(
    targetUserId: string,
    enabled: boolean,
    actorId: string,
  ): Promise<PublicUserProfile> {
    const updated = await this.users.setCourierEnabled(targetUserId, enabled, actorId);
    if (!updated) {
      throw new NotFoundError('Usuario no encontrado.');
    }
    return {
      id: updated.id,
      fullName: updated.fullName,
      email: updated.email,
      roles: updated.roles,
      courierEnabled: updated.roles.includes('COURIER'),
      status: updated.status,
    };
  }
}
