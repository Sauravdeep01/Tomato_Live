import { env } from '../config/env.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';

let defaultStore = null;

export function setRateLimitStore(store) {
  defaultStore = store;
}

export function getRateLimitStore() {
  return defaultStore;
}

function defaultKeyGenerator(req) {
  return req.user?.id ? `user:${req.user.id}` : `ip:${req.ip || 'unknown'}`;
}

export function createRateLimiter({
  windowMs = env.rateLimitWindowMs,
  max = env.rateLimitMax,
  keyPrefix = 'rl',
  keyGenerator = defaultKeyGenerator,
  skip = null,
  store = null,
} = {}) {
  return async (req, res, next) => {
    if (!env.rateLimitEnabled || (skip && skip(req))) {
      return next();
    }

    const activeStore = store || defaultStore;
    if (!activeStore || (typeof activeStore.isReady === 'function' && !activeStore.isReady())) {
      return next();
    }

    try {
      const key = `${keyPrefix}:${keyGenerator(req)}`;
      const { count, resetAt } = await activeStore.increment(key, windowMs);
      const remaining = Math.max(0, max - count);

      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)));

      if (count > max) {
        return next(new AppError('Too many requests', 429, 'RATE_LIMIT_EXCEEDED'));
      }

      return next();
    } catch (error) {
      logger.error('Rate limit store error', { code: error.code });
      return next();
    }
  };
}
