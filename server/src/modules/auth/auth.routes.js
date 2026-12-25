import { Router } from 'express';
import { env } from '../../config/env.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { loginSchema, registerSchema } from './auth.schema.js';
import { getCurrentUser, listUsers, loginUser, registerUser } from './auth.service.js';

const router = Router();

const authRateLimiter = createRateLimiter({
  keyPrefix: 'auth',
  windowMs: env.rateLimitWindowMs,
  max: env.authRateLimitMax,
});

router.post('/register', authRateLimiter, validate({ body: registerSchema }), async (req, res, next) => {
  try {
    const result = await registerUser(req.body);
    return res.status(201).json(result);
  } catch (error) {
    return next(error);
  }
});

router.post('/login', authRateLimiter, validate({ body: loginSchema }), async (req, res, next) => {
  try {
    const result = await loginUser(req.body);
    return res.status(200).json(result);
  } catch (error) {
    return next(error);
  }
});

router.get('/me', requireAuth, async (req, res, next) => {
  try {
    const user = await getCurrentUser(req.user.id);
    return res.status(200).json({ user });
  } catch (error) {
    return next(error);
  }
});

router.get('/admin/users', requireAuth, requireRole('admin'), async (_req, res, next) => {
  try {
    const users = await listUsers();
    return res.status(200).json({ users });
  } catch (error) {
    return next(error);
  }
});

export default router;
