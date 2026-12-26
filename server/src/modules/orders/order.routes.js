import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { orderCreateRateLimiter } from '../../middleware/routeLimiters.js';
import { validate } from '../../middleware/validate.js';
import { createOrderSchema, orderIdParamSchema, updateOrderStatusSchema } from './order.schema.js';
import { createOrder, getOrderById, updateOrderStatus } from './order.service.js';
import { getOrderTrackingSnapshot } from '../tracking/tracking.service.js';

const router = Router();

router.post(
  '/',
  requireAuth,
  requireRole('customer'),
  orderCreateRateLimiter,
  validate({ body: createOrderSchema }),
  async (req, res, next) => {
    try {
      const rawKey = req.get('Idempotency-Key');
      const idempotencyKey = rawKey !== undefined ? rawKey.trim() : undefined;

      const { statusCode, body, replayed } = await createOrder({
        user: req.user,
        input: req.body,
        idempotencyKey,
      });

      if (replayed) {
        res.setHeader('X-Idempotent-Replay', 'true');
      }

      return res.status(statusCode).json(body);
    } catch (error) {
      return next(error);
    }
  },
);

router.post(
  '/:id/status',
  requireAuth,
  validate({ params: orderIdParamSchema, body: updateOrderStatusSchema }),
  async (req, res, next) => {
    try {
      const result = await updateOrderStatus({
        orderId: req.validated.params.id,
        toStatus: req.body.status,
        reason: req.body.reason,
        user: req.user,
      });

      return res.status(200).json(result);
    } catch (error) {
      return next(error);
    }
  },
);

router.get(
  '/:id/track',
  requireAuth,
  validate({ params: orderIdParamSchema }),
  async (req, res, next) => {
    try {
      const snapshot = await getOrderTrackingSnapshot({
        orderId: req.validated.params.id,
        user: req.user,
      });

      return res.status(200).json(snapshot);
    } catch (error) {
      return next(error);
    }
  },
);

router.get(
  '/:id',
  requireAuth,
  validate({ params: orderIdParamSchema }),
  async (req, res, next) => {
    try {
      const result = await getOrderById({
        orderId: req.validated.params.id,
        user: req.user,
      });

      return res.status(200).json(result);
    } catch (error) {
      return next(error);
    }
  },
);

export default router;
