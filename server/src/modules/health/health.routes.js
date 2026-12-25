import { Router } from 'express';
import { checkDatabaseConnection } from '../../config/prisma.js';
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

  try {
    await checkDatabaseConnection();

    return res.status(200).json({
      status: 'ok',
      ...basePayload,
      database: {
        status: 'connected',
      },
    });
  } catch (error) {
    logger.error('Database health check failed', { code: error.code });

    return res.status(503).json({
      status: 'degraded',
      ...basePayload,
      database: {
        status: 'disconnected',
      },
    });
  }
});

export default router;
