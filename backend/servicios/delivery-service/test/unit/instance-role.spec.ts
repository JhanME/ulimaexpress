import jwt from 'jsonwebtoken';
import request from 'supertest';
import { createLogger } from '@ulexpress/shared';
import { createDeliveryApp } from '../../src/app';
import { CourierService } from '../../src/application/services/courier.service';
import { DeliveryService } from '../../src/application/services/delivery.service';
import { OfferService } from '../../src/application/services/offer.service';

// ESC-18: cualquier instancia sirve lecturas; solo la que tiene el lease acepta escrituras.
describe('delivery-service instance + writer lease (ESC-18)', () => {
  const jwtSecret = 'test-secret-key-with-at-least-32-chars';
  const token = jwt.sign({ roles: ['STUDENT'], fullName: 'Comprador' }, jwtSecret, {
    subject: 'usr-buyer-001',
    jwtid: 'jti-esc18',
    expiresIn: 3600,
  });
  const tracking = {
    deliveryId: 'delivery-001',
    status: 'EN_CAMINO',
    estimatedArrivalAt: null,
    courierLocation: null,
    events: [],
  };
  const deliveryService = {
    getTracking: jest.fn().mockResolvedValue(tracking),
    markPickedUp: jest.fn(),
  } as unknown as DeliveryService;

  function build(id: string, holder: boolean) {
    return createDeliveryApp({
      jwtSecret,
      courierService: {} as CourierService,
      offerService: {} as OfferService,
      deliveryService,
      logger: createLogger('delivery-service-test', 'error'),
      instance: {
        id,
        role: 'standby',
        lease: {
          isHolder: () => holder,
          state: () => ({
            instanceId: id,
            holder,
            fencingToken: holder ? '7' : null,
            leaseHolder: holder ? id : 'delivery-primary',
            leaseToken: '7',
            leaseExpiresAt: null,
          }),
        },
      },
    });
  }

  it('sin lease: sirve el seguimiento con el mismo contrato e identifica la instancia', async () => {
    const res = await request(build('delivery-backup', false))
      .get('/api/v1/deliveries/delivery-001/tracking')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(tracking);
    expect(res.headers['x-delivery-instance']).toBe('delivery-backup');
  });

  it('sin lease: rechaza escrituras con 503 NOT_LEASE_HOLDER sin ejecutarlas', async () => {
    const res = await request(build('delivery-primary', false))
      .patch('/api/v1/deliveries/delivery-001/pickup')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('NOT_LEASE_HOLDER');
    expect(deliveryService.markPickedUp).not.toHaveBeenCalled();
  });

  it('/health/writer refleja el lease', async () => {
    const holder = await request(build('delivery-backup', true)).get('/health/writer');
    expect(holder.status).toBe(200);
    expect(holder.body).toMatchObject({ instance: 'delivery-backup', writer: true });
    const other = await request(build('delivery-primary', false)).get('/health/writer');
    expect(other.status).toBe(503);
    expect(other.body.lease.leaseHolder).toBe('delivery-primary');
  });
});
