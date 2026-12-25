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

export const env = Object.freeze({
  nodeEnv: parseEnum(process.env.NODE_ENV, ALLOWED_NODE_ENVS, 'development', 'NODE_ENV'),
  port: parsePort(process.env.PORT),
  logLevel: parseEnum(process.env.LOG_LEVEL, ALLOWED_LOG_LEVELS, 'info', 'LOG_LEVEL'),
  databaseUrl: parseDatabaseUrl(process.env.DATABASE_URL),
});
