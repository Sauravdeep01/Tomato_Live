import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { supportRateLimiter } from '../../middleware/routeLimiters.js';
import { validate } from '../../middleware/validate.js';
import { supportAskSchema } from './support.schema.js';
import { answerSupportQuestion } from './support.service.js';

const router = Router();

router.post(
  '/ask',
  supportRateLimiter,
  requireAuth,
  validate({ body: supportAskSchema }),
  async (req, res, next) => {
    try {
      const result = await answerSupportQuestion({
        orderId: req.body.orderId,
        question: req.body.question,
        user: req.user,
      });

      return res.status(200).json(result);
    } catch (error) {
      return next(error);
    }
  },
);

export default router;
