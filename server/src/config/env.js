import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../.env'), quiet: true });

const DEFAULT_PORT = 3000;
const ALLOWED_NODE_ENVS = new Set(['development', 'test', 'production']);
const ALLOWED_LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);

function parsePort(rawPort) {
  if (rawPort === undefined || rawPort === '') {
    return DEFAULT_PORT;
  }

  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid PORT environment variable. Must be an integer between 1 and 65535.');
  }

  return port;
}

function parseDatabaseUrl(rawUrl) {
  if (!rawUrl || rawUrl.trim() === '') {
    throw new Error(
      'Missing required environment variable: DATABASE_URL. Configure it in server/.env.',
    );
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid DATABASE_URL environment variable. Must be a valid PostgreSQL URL.');
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(
      'Invalid DATABASE_URL protocol. Expected postgresql:// or postgres://.',
    );
  }

  return rawUrl;
}

function parseEnum(value, allowedValues, fallback, name) {
  const normalized = (value || fallback).trim().toLowerCase();
  if (!allowedValues.has(normalized)) {
    throw new Error(
      `Invalid ${name} environment variable. Allowed values: ${Array.from(allowedValues).join(', ')}.`,
    );
  }
  return normalized;
}

function parsePositiveInt(rawValue, fallback, name, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (rawValue === undefined || rawValue === '') {
    return fallback;
  }

  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name} environment variable. Must be an integer between ${min} and ${max}.`);
  }

  return parsed;
}

function parseBoolean(rawValue, fallback, name) {
  if (rawValue === undefined || rawValue === '') {
    return fallback;
  }

  const normalized = rawValue.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid ${name} environment variable. Allowed values: true, false.`);
}

function parseRequiredSecret(rawSecret, name, minLength = 1) {
  if (!rawSecret || rawSecret.trim().length < minLength) {
    throw new Error(
      `Missing or weak ${name} environment variable (minimum ${minLength} characters).`,
    );
  }
  return rawSecret;
}

export const env = Object.freeze({
  nodeEnv: parseEnum(process.env.NODE_ENV, ALLOWED_NODE_ENVS, 'development', 'NODE_ENV'),
  port: parsePort(process.env.PORT),
  logLevel: parseEnum(process.env.LOG_LEVEL, ALLOWED_LOG_LEVELS, 'info', 'LOG_LEVEL'),
  databaseUrl: parseDatabaseUrl(process.env.DATABASE_URL),
  jwtSecret: parseRequiredSecret(process.env.JWT_SECRET, 'JWT_SECRET', 16),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN?.trim() || '24h',
  paymentWebhookSecret: parseRequiredSecret(
    process.env.PAYMENT_WEBHOOK_SECRET,
    'PAYMENT_WEBHOOK_SECRET',
    8,
  ),
  paymentWebhookToleranceSeconds: parsePositiveInt(
    process.env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
    300,
    'PAYMENT_WEBHOOK_TOLERANCE_SECONDS',
  ),
  bcryptRounds: parsePositiveInt(process.env.BCRYPT_ROUNDS, 10, 'BCRYPT_ROUNDS', { min: 4, max: 15 }),
  rateLimitEnabled: parseBoolean(process.env.RATE_LIMIT_ENABLED, true, 'RATE_LIMIT_ENABLED'),
  rateLimitWindowMs: parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60_000, 'RATE_LIMIT_WINDOW_MS'),
  rateLimitMax: parsePositiveInt(process.env.RATE_LIMIT_MAX, 120, 'RATE_LIMIT_MAX'),
  authRateLimitMax: parsePositiveInt(process.env.AUTH_RATE_LIMIT_MAX, 20, 'AUTH_RATE_LIMIT_MAX'),
  orderCreateRateLimitMax: parsePositiveInt(
    process.env.ORDER_CREATE_RATE_LIMIT_MAX,
    30,
    'ORDER_CREATE_RATE_LIMIT_MAX',
  ),
  locationRateLimitMax: parsePositiveInt(
    process.env.LOCATION_RATE_LIMIT_MAX,
    120,
    'LOCATION_RATE_LIMIT_MAX',
  ),
  supportRateLimitMax: parsePositiveInt(
    process.env.SUPPORT_RATE_LIMIT_MAX,
    30,
    'SUPPORT_RATE_LIMIT_MAX',
  ),
  evalRateLimitEnabled: parseBoolean(process.env.EVAL_RATE_LIMIT_ENABLED, false, 'EVAL_RATE_LIMIT_ENABLED'),
  evalRateLimitMax: parsePositiveInt(process.env.EVAL_RATE_LIMIT_MAX, 500, 'EVAL_RATE_LIMIT_MAX'),
  redisHost: process.env.REDIS_HOST?.trim() || 'localhost',
  redisPort: parsePort(process.env.REDIS_PORT ?? '6379'),
  redisPassword: process.env.REDIS_PASSWORD?.trim() || undefined,
  riderOfflineSeconds: parsePositiveInt(process.env.RIDER_OFFLINE_SECONDS, 60, 'RIDER_OFFLINE_SECONDS'),
  riderGeoSearchRadiusKm: parsePositiveInt(
    process.env.RIDER_GEO_SEARCH_RADIUS_KM,
    5,
    'RIDER_GEO_SEARCH_RADIUS_KM',
  ),
  dispatchOfferTtlSeconds: parsePositiveInt(
    process.env.DISPATCH_OFFER_TTL_SECONDS,
    30,
    'DISPATCH_OFFER_TTL_SECONDS',
  ),
  dispatchMaxRetries: parsePositiveInt(
    process.env.DISPATCH_MAX_RETRIES,
    5,
    'DISPATCH_MAX_RETRIES',
  ),
  dispatchRetryDelayMs: parsePositiveInt(
    process.env.DISPATCH_RETRY_DELAY_MS,
    10_000,
    'DISPATCH_RETRY_DELAY_MS',
  ),
  dispatchConcurrency: parsePositiveInt(
    process.env.DISPATCH_CONCURRENCY,
    5,
    'DISPATCH_CONCURRENCY',
  ),
  outboxPollIntervalMs: parsePositiveInt(
    process.env.OUTBOX_POLL_INTERVAL_MS,
    1_000,
    'OUTBOX_POLL_INTERVAL_MS',
  ),
  outboxBatchSize: parsePositiveInt(
    process.env.OUTBOX_BATCH_SIZE,
    25,
    'OUTBOX_BATCH_SIZE',
  ),
  surgeThresholdRatio: Number(process.env.SURGE_THRESHOLD_RATIO || '1.5'),
  surgeSensitivity: Number(process.env.SURGE_SENSITIVITY || '0.25'),
  surgeMaxMultiplier: Number(process.env.SURGE_MAX_MULTIPLIER || '2.0'),
  batchMaxPickupDistanceKm: Number(process.env.BATCH_MAX_PICKUP_DISTANCE_KM || '1.5'),
  batchMaxDropDistanceKm: Number(process.env.BATCH_MAX_DROP_DISTANCE_KM || '3.0'),
  etaAvgSpeedKmh: Number(process.env.ETA_AVG_SPEED_KMH || '25'),
  enableEvalEndpoints: parseBoolean(
    process.env.ENABLE_EVAL_ENDPOINTS,
    false,
    'ENABLE_EVAL_ENDPOINTS',
  ),
});
