import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { riderIdParamSchema, updateLocationSchema } from './rider.schema.js';
import { updateLocationController } from './rider.controller.js';

const router = Router();

router.post(
  '/:id/location',
  requireAuth,
  requireRole('rider'),
  validate({ params: riderIdParamSchema, body: updateLocationSchema }),
  updateLocationController,
);

export default router;
