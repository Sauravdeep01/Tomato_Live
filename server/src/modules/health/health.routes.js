import { Router } from 'express';
import { checkDatabaseConnection } from '../../config/prisma.js';
import { checkRedisConnection } from '../../config/redis.js';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';

const router = Router();

router.get('/', async (_req, res) => {
  const basePayload = {
    service: 'tomato-live',
    environment: env.nodeEnv,
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
  };

  const [dbResult, redisResult] = await Promise.allSettled([
    checkDatabaseConnection(),
    checkRedisConnection(),
  ]);

  const dbConnected = dbResult.status === 'fulfilled';
  const redisConnected = redisResult.status === 'fulfilled';

  if (!dbConnected) {
    logger.error('Database health check failed', { code: dbResult.reason?.code });
  }

  if (!redisConnected) {
    logger.error('Redis health check failed', { code: redisResult.reason?.code });
  }

  const allHealthy = dbConnected && redisConnected;
  return res.status(allHealthy ? 200 : 503).json({
    status: allHealthy ? 'ok' : 'degraded',
    ...basePayload,
    database: { status: dbConnected ? 'connected' : 'disconnected' },
    redis: { status: redisConnected ? 'connected' : 'disconnected' },
  });
});

export default router;
