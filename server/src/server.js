import http from 'node:http';
import { env } from './config/env.js';
import { createApp } from './app.js';
import { checkDatabaseConnection, disconnectDatabase } from './config/prisma.js';
import { checkRedisConnection, disconnectRedis } from './config/redis.js';
import { attachTrackingSocket, closeTrackingSocket } from './sockets/tracking.socket.js';
import { logger } from './utils/logger.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

let server = null;
let isShuttingDown = false;

async function shutdown(exitCode = 0) {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  const forceExitTimer = setTimeout(() => {
    logger.error('Shutdown timed out');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();

  try {
    await closeTrackingSocket();

    if (server?.listening) {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }

    await Promise.allSettled([disconnectDatabase(), disconnectRedis()]);
    clearTimeout(forceExitTimer);
    console.log('Server stopped.');
    process.exit(exitCode);
  } catch (error) {
    logger.error('Shutdown failed', { code: error.code });
    clearTimeout(forceExitTimer);
    process.exit(1);
  }
}

async function start() {
  const app = createApp();
  server = http.createServer(app);
  attachTrackingSocket(server);

  server.on('error', (error) => {
    logger.error('HTTP server error', { code: error.code });
    process.exit(1);
  });

  await new Promise((resolve) => {
    server.listen(env.port, resolve);
  });

  console.log(`Server running successfully on port ${env.port}`);

  try {
    await checkDatabaseConnection();
  } catch (error) {
    logger.error('Database connection failed', { code: error.code });
  }

  try {
    await checkRedisConnection();
  } catch (error) {
    logger.error('Redis connection failed', { code: error.code });
  }
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

process.on('unhandledRejection', () => {
  logger.error('Unhandled promise rejection');
  void shutdown(1);
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception', { code: error.code });
  void shutdown(1);
});

start().catch((error) => {
  logger.error('Failed to start server', { code: error.code });
  process.exit(1);
});
