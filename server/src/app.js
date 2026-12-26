import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { openApiSpec } from './docs/openapi.js';
import { env } from './config/env.js';
import { redis } from './config/redis.js';
import { createRateLimiter, setRateLimitStore } from './middleware/rateLimit.js';
import { createRedisRateLimitStore } from './middleware/redisRateLimitStore.js';
import healthRouter from './modules/health/health.routes.js';
import authRouter from './modules/auth/auth.routes.js';
import ordersRouter from './modules/orders/order.routes.js';
import ridersRouter from './modules/riders/rider.routes.js';
import dispatchRouter from './modules/dispatch/dispatch.routes.js';
import supportRouter from './modules/support/support.routes.js';
import evalRouter from './modules/evaluation/eval.routes.js';
import { paymentWebhookHandler } from './modules/payments/payment.routes.js';
import { notFoundHandler } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';

setRateLimitStore(createRedisRateLimitStore(redis));

export function createApp() {
  const app = express();

  app.disable('x-powered-by');

  app.post(
    '/api/payments/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
    paymentWebhookHandler,
  );

  app.use(express.json({ limit: '1mb' }));

  app.get('/', (_req, res) =>
    res.status(200).json({
      service: 'tomato-live',
      status: 'ok',
      health: '/api/health',
      docs: '/docs',
    }),
  );

  app.get('/docs.json', (_req, res) => res.status(200).json(openApiSpec));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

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
  app.use('/api/riders', ridersRouter);
  app.use('/api/dispatch', dispatchRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/eval', evalRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
