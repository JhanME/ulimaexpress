import { ForbiddenError } from '@ulexpress/shared';
import { centsToAmount, Delivery, OfferStatus } from '../../domain/entities/delivery.entity';
import {
  AcceptOfferResult,
  CourierRepository,
  OfferRepository,
} from '../../domain/ports/repositories';

export interface OfferDto {
  id: string;
  deliveryId: string;
  orderId: string;
  pickup: Delivery['pickup'];
  dropoff: Delivery['dropoff'];
  distanceMeters: number;
  estimatedMinutes: number;
  compensation: {
    amount: number;
    currency: 'PEN';
  };
  status: OfferStatus;
  expiresAt: string;
  /** RF4.3: ronda de búsqueda (1, 2, …). Opcional en el contrato: los clientes pueden ignorarlo. */
  roundNumber?: number;
}

export class OfferService {
  constructor(
    private readonly couriers: CourierRepository,
    private readonly offers: OfferRepository,
  ) {}

  async listOffers(
    userId: string,
    fullName = 'Repartidor UL',
    status?: OfferStatus,
  ): Promise<{
    items: OfferDto[];
    total: number;
  }> {
    const courier = await this.couriers.findOrCreateByUserId(userId, fullName);
    if (!courier.enabled) {
      throw new ForbiddenError('Tu perfil de repartidor no se encuentra habilitado.');
    }

    // Sin parámetro: solo la bandeja vigente (PENDING no vencidas).
    const list = await this.offers.listForCourier(courier.id, status ?? 'PENDING');
    const items: OfferDto[] = list.map((o) => ({
      id: o.id,
      deliveryId: o.deliveryId,
      orderId: o.orderId,
      pickup: o.pickup,
      dropoff: o.dropoff,
      distanceMeters: o.distanceMeters,
      estimatedMinutes: o.estimatedMinutes,
      compensation: {
        amount: centsToAmount(o.compensationCents),
        currency: o.currency,
      },
      status: o.status,
      expiresAt: o.expiresAt.toISOString(),
      roundNumber: o.roundNumber,
    }));

    return { items, total: items.length };
  }

  async acceptOffer(
    userId: string,
    offerId: string,
    fullName = 'Repartidor UL',
    idempotencyKey?: string,
  ): Promise<AcceptOfferResult> {
    const courier = await this.couriers.findOrCreateByUserId(userId, fullName);
    if (!courier.enabled) {
      throw new ForbiddenError('Tu perfil de repartidor no se encuentra habilitado.');
    }

    return this.offers.acceptOfferAtomically({
      offerId,
      courierId: courier.id,
      actorUserId: userId,
      idempotencyKey,
    });
  }

  async rejectOffer(userId: string, offerId: string, fullName = 'Repartidor UL'): Promise<void> {
    const courier = await this.couriers.findOrCreateByUserId(userId, fullName);
    if (!courier.enabled) {
      throw new ForbiddenError('Tu perfil de repartidor no se encuentra habilitado.');
    }

    await this.offers.rejectOffer(offerId, courier.id, userId);
  }
}
