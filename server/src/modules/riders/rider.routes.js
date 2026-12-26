import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { locationRateLimiter } from '../../middleware/routeLimiters.js';
import { validate } from '../../middleware/validate.js';
import {
  offerActionParamSchema,
  riderIdParamSchema,
  updateLocationSchema,
} from './rider.schema.js';
import {
  acceptOfferController,
  listOffersController,
  rejectOfferController,
  updateLocationController,
} from './rider.controller.js';

const router = Router();

router.post(
  '/:id/location',
  locationRateLimiter,
  requireAuth,
  requireRole('rider'),
  validate({ params: riderIdParamSchema, body: updateLocationSchema }),
  updateLocationController,
);

router.get(
  '/:id/offers',
  requireAuth,
  requireRole('rider'),
  validate({ params: riderIdParamSchema }),
  listOffersController,
);

router.post(
  '/:id/offers/:offerId/accept',
  requireAuth,
  requireRole('rider'),
  validate({ params: offerActionParamSchema }),
  acceptOfferController,
);

router.post(
  '/:id/offers/:offerId/reject',
  requireAuth,
  requireRole('rider'),
  validate({ params: offerActionParamSchema }),
  rejectOfferController,
);

export default router;
