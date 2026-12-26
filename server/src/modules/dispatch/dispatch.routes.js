import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { assignBatchAtomically, MAX_BATCH_SIZE } from './batching.service.js';
import { computeDemandSnapshot } from './surge.service.js';

const router = Router();

const batchAssignSchema = z.object({
  riderId: z.string().uuid('Invalid riderId'),
  orderIds: z
    .array(z.string().uuid('Invalid orderId'))
    .length(MAX_BATCH_SIZE, `Batch requires exactly ${MAX_BATCH_SIZE} orders`),
});

router.post(
  '/batch',
  requireAuth,
  requireRole('admin'),
  validate({ body: batchAssignSchema }),
  async (req, res, next) => {
    try {
      const result = await assignBatchAtomically({
        riderId: req.body.riderId,
        orderIds: req.body.orderIds,
      });
      return res.status(200).json(result);
    } catch (error) {
      return next(error);
    }
  },
);

router.get('/surge', requireAuth, requireRole('admin'), async (_req, res, next) => {
  try {
    const snapshot = await computeDemandSnapshot();
    return res.status(200).json(snapshot);
  } catch (error) {
    return next(error);
  }
});

export default router;
