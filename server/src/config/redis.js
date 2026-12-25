import Redis from 'ioredis';
import { env } from './env.js';
import { logger } from '../utils/logger.js';

let lastErrorCode = null;

export const redis = new Redis({
  host: env.redisHost,
  port: env.redisPort,
  password: env.redisPassword,
  lazyConnect: true,
  enableOfflineQueue: false,
  maxRetriesPerRequest: 2,
  connectTimeout: 5_000,
  retryStrategy(times) {
    return Math.min(times * 250, 5_000);
  },
});

redis.on('ready', () => {
  lastErrorCode = null;
});

redis.on('error', (error) => {
  const code = error?.code || 'REDIS_ERROR';
  if (code !== lastErrorCode) {
    lastErrorCode = code;
    logger.error('Redis connection error', { code });
  }
});

export async function connectRedis() {
  if (redis.status === 'wait') {
    await redis.connect();
  }
}

export async function checkRedisConnection() {
  if (redis.status === 'wait') {
    await redis.connect();
  }
  const pong = await redis.ping();
  if (pong !== 'PONG') {
    throw new Error('Unexpected Redis ping response');
  }
}

export async function disconnectRedis() {
  if (redis.status === 'end' || redis.status === 'wait') {
    return;
  }
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}
