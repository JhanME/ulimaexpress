import { NextFunction, Request, Response, Router } from 'express';
import { readIdempotencyKey, requireRoles, validateRequest } from '@ulexpress/shared';
import { CourierService } from '../../application/services/courier.service';
import { DeliveryService } from '../../application/services/delivery.service';
import { OfferService } from '../../application/services/offer.service';
import { Delivery } from '../../domain/entities/delivery.entity';
import {
  abandonmentSchema,
  availabilitySchema,
  confirmationSchema,
  incidentSchema,
  locationUpdateSchema,
  offersQuerySchema,
} from '../dtos/delivery.dtos';

function serializeDelivery(d: Delivery) {
  return {
    id: d.id,
    orderId: d.orderId,
    courierId: d.courierId,
    status: d.status,
    pickup: d.pickup,
    dropoff: d.dropoff,
    assignedAt: d.assignedAt ? d.assignedAt.toISOString() : null,
    updatedAt: d.updatedAt.toISOString(),
  };
}

export function createDeliveryRoutes(params: {
  courierService: CourierService;
  offerService: OfferService;
  deliveryService: DeliveryService;
  authMiddleware: (req: Request, res: Response, next: NextFunction) => Promise<void>;
}): Router {
  const router = Router();
  const { courierService, offerService, deliveryService, authMiddleware } = params;

  router.get('/couriers/me', authMiddleware, requireRoles('COURIER'), async (req, res, next) => {
    try {
      const p = req.principal!;
      const profile = await courierService.getProfile(p.userId, p.fullName);
      res.status(200).json({
        id: profile.id,
        userId: profile.userId,
        fullName: profile.fullName,
        enabled: profile.enabled,
        availability: profile.availability,
        locationConsent: profile.locationConsent,
        activeDeliveryId: profile.activeDeliveryId,
      });
    } catch (err) {
      next(err);
    }
  });

  router.patch(
    '/couriers/me/availability',
    authMiddleware,
    requireRoles('COURIER'),
    validateRequest({ body: availabilitySchema }),
    async (req, res, next) => {
      try {
        const p = req.principal!;
        const updated = await courierService.updateAvailability({
          userId: p.userId,
          fullName: p.fullName,
          availability: req.body.availability,
          locationConsent: req.body.locationConsent,
        });
        res.status(200).json({
          courierId: updated.id,
          availability: updated.availability,
          locationConsent: updated.locationConsent,
          updatedAt: updated.updatedAt.toISOString(),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.put(
    '/couriers/me/location',
    authMiddleware,
    requireRoles('COURIER'),
    validateRequest({ body: locationUpdateSchema }),
    async (req, res, next) => {
      try {
        await courierService.updateLocation({
          userId: req.principal!.userId,
          location: req.body,
        });
        res.status(204).send();
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/delivery-offers',
    authMiddleware,
    requireRoles('COURIER'),
    validateRequest({ query: offersQuerySchema }),
    async (req, res, next) => {
      try {
        const p = req.principal!;
        const status = req.query.status as Parameters<OfferService['listOffers']>[2];
        const result = await offerService.listOffers(p.userId, p.fullName, status);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/delivery-offers/:offerId/accept',
    authMiddleware,
    requireRoles('COURIER'),
    async (req, res, next) => {
      try {
        const p = req.principal!;
        const idempotencyKey = readIdempotencyKey(req);
        const result = await offerService.acceptOffer(
          p.userId,
          String(req.params.offerId),
          p.fullName,
          idempotencyKey,
        );
        if (idempotencyKey) {
          res.setHeader('Idempotency-Key', idempotencyKey);
          res.setHeader('Idempotent-Replayed', String(result.replayed));
        }
        res.status(200).json(serializeDelivery(result.delivery));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/delivery-offers/:offerId/reject',
    authMiddleware,
    requireRoles('COURIER'),
    async (req, res, next) => {
      try {
        const p = req.principal!;
        await offerService.rejectOffer(p.userId, String(req.params.offerId), p.fullName);
        res.status(204).send();
      } catch (err) {
        next(err);
      }
    },
  );

  router.get('/deliveries/:deliveryId', authMiddleware, async (req, res, next) => {
    try {
      const p = req.principal!;
      const delivery = await deliveryService.getDelivery(
        p.userId,
        p.roles,
        String(req.params.deliveryId),
      );
      res.status(200).json(serializeDelivery(delivery));
    } catch (err) {
      next(err);
    }
  });

  router.patch(
    '/deliveries/:deliveryId/pickup',
    authMiddleware,
    requireRoles('COURIER'),
    async (req, res, next) => {
      try {
        const delivery = await deliveryService.markPickedUp(
          req.principal!.userId,
          String(req.params.deliveryId),
        );
        res.status(200).json(serializeDelivery(delivery));
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/deliveries/:deliveryId/start',
    authMiddleware,
    requireRoles('COURIER'),
    async (req, res, next) => {
      try {
        const delivery = await deliveryService.startTrip(
          req.principal!.userId,
          String(req.params.deliveryId),
        );
        res.status(200).json(serializeDelivery(delivery));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get('/deliveries/:deliveryId/tracking', authMiddleware, async (req, res, next) => {
    try {
      const p = req.principal!;
      const tracking = await deliveryService.getTracking(
        p.userId,
        p.roles,
        String(req.params.deliveryId),
      );
      res.status(200).json(tracking);
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/deliveries/:deliveryId/confirmation',
    authMiddleware,
    requireRoles('COURIER'),
    validateRequest({ body: confirmationSchema }),
    async (req, res, next) => {
      try {
        const delivery = await deliveryService.confirmDelivery(
          req.principal!.userId,
          String(req.params.deliveryId),
          req.body.code,
        );
        res.status(200).json(serializeDelivery(delivery));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/deliveries/:deliveryId/abandonment',
    authMiddleware,
    requireRoles('COURIER'),
    validateRequest({ body: abandonmentSchema }),
    async (req, res, next) => {
      try {
        const result = await deliveryService.abandonDelivery(
          req.principal!.userId,
          String(req.params.deliveryId),
          req.body.reason,
          req.body.notes,
        );
        res.status(202).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/deliveries/:deliveryId/incident',
    authMiddleware,
    requireRoles('COURIER'),
    validateRequest({ body: incidentSchema }),
    async (req, res, next) => {
      try {
        const incident = await deliveryService.reportIncident(
          req.principal!.userId,
          String(req.params.deliveryId),
          req.body.type,
          req.body.description,
          req.body.evidenceUrls,
        );
        res.status(201).json({
          incidentId: incident.incidentId,
          deliveryId: incident.deliveryId,
          deliveryStatus: incident.deliveryStatus,
          createdAt: incident.createdAt.toISOString(),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
