import { env } from '../config/env.js';
import { createRateLimiter } from './rateLimit.js';

export const orderCreateRateLimiter = createRateLimiter({
  keyPrefix: 'orders:create',
  windowMs: env.rateLimitWindowMs,
  max: env.orderCreateRateLimitMax,
});

export const locationRateLimiter = createRateLimiter({
  keyPrefix: 'riders:location',
  windowMs: env.rateLimitWindowMs,
  max: env.locationRateLimitMax,
});

export const supportRateLimiter = createRateLimiter({
  keyPrefix: 'support:ask',
  windowMs: env.rateLimitWindowMs,
  max: env.supportRateLimitMax,
});

export const evalRateLimiter = createRateLimiter({
  keyPrefix: 'eval',
  windowMs: env.rateLimitWindowMs,
  max: env.evalRateLimitMax,
  skip: () => !env.evalRateLimitEnabled,
});
