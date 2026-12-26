import { Router } from 'express';
import { env } from '../../config/env.js';
import { evalRateLimiter } from '../../middleware/routeLimiters.js';
import { validate } from '../../middleware/validate.js';
import { AppError } from '../../utils/AppError.js';
import { createEvalActorsSchema } from './eval.schema.js';
import { createEvaluationActors } from './eval.service.js';

const router = Router();

function requireEvalEnabled(_req, _res, next) {
  const flag = process.env.ENABLE_EVAL_ENDPOINTS;
  const enabled =
    flag !== undefined ? flag.trim().toLowerCase() === 'true' : env.enableEvalEndpoints;

  if (!enabled) {
    return next(new AppError('Evaluation endpoints are disabled', 404, 'NOT_FOUND'));
  }

  return next();
}

router.post(
  '/actors',
  evalRateLimiter,
  requireEvalEnabled,
  validate({ body: createEvalActorsSchema }),
  async (req, res, next) => {
    try {
      const result = await createEvaluationActors(req.body);
      return res.status(201).json(result);
    } catch (error) {
      return next(error);
    }
  },
);

export default router;
