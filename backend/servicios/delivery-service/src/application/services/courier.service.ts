import { ConflictError, ForbiddenError, ValidationError } from '@ulexpress/shared';
import { CourierProfile, GeoPoint } from '../../domain/entities/delivery.entity';
import { CourierRepository } from '../../domain/ports/repositories';

export class CourierService {
  constructor(private readonly couriers: CourierRepository) {}

  async getProfile(userId: string, fullName = 'Repartidor UL'): Promise<CourierProfile> {
    return this.couriers.findOrCreateByUserId(userId, fullName);
  }

  async updateAvailability(params: {
    userId: string;
    fullName?: string;
    availability: 'DISPONIBLE' | 'NO_DISPONIBLE';
    locationConsent: boolean;
  }): Promise<CourierProfile> {
    const courier = await this.couriers.findOrCreateByUserId(
      params.userId,
      params.fullName ?? 'Repartidor UL',
    );

    if (!courier.enabled) {
      throw new ForbiddenError('Tu perfil de repartidor no se encuentra habilitado.');
    }

    if (courier.activeDeliveryId !== null) {
      throw new ConflictError(
        'No puedes activar otra disponibilidad mientras exista una entrega activa.',
        'COURIER_HAS_ACTIVE_DELIVERY',
      );
    }

    if (params.availability === 'DISPONIBLE' && !params.locationConsent) {
      throw new ValidationError(
        'Debes otorgar consentimiento de ubicacion para activar tu disponibilidad.',
      );
    }

    return this.couriers.updateAvailability(
      courier.id,
      params.availability,
      params.availability === 'DISPONIBLE' ? params.locationConsent : false,
    );
  }

  async updateLocation(params: { userId: string; location: GeoPoint }): Promise<void> {
    const courier = await this.couriers.findByUserId(params.userId);
    if (!courier || !courier.enabled) {
      throw new ForbiddenError('No tienes permiso para reportar ubicacion.');
    }

    const canShare =
      courier.locationConsent &&
      (courier.availability === 'DISPONIBLE' || courier.activeDeliveryId !== null);

    if (!canShare) {
      throw new ForbiddenError(
        'La ubicacion solo se registra con consentimiento durante disponibilidad o entrega activa.',
      );
    }

    await this.couriers.saveLocation(courier.id, params.location);
  }
}
