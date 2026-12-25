import express from 'express';
import { env } from './config/env.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import healthRouter from './modules/health/health.routes.js';
import authRouter from './modules/auth/auth.routes.js';
import ordersRouter from './modules/orders/order.routes.js';
import { paymentWebhookHandler } from './modules/payments/payment.routes.js';
import { notFoundHandler } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');

  app.post(
    '/api/payments/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
    paymentWebhookHandler,
  );

  app.use(express.json({ limit: '1mb' }));

  app.use(
    '/api',
    createRateLimiter({
      keyPrefix: 'api',
      windowMs: env.rateLimitWindowMs,
      max: env.rateLimitMax,
      skip: (req) => req.path.startsWith('/eval') || req.path === '/health',
    }),
  );

  app.use('/api/health', healthRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/orders', ordersRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
