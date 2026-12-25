import crypto from 'node:crypto';
import { AppError } from '../../utils/AppError.js';

const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/i;

export function parseSignatureHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new AppError('Missing X-Signature header', 401, 'MISSING_SIGNATURE');
  }

  let timestampRaw = null;
  let signatureHex = null;

  for (const part of headerValue.split(',')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();

    if (key === 't' && !timestampRaw) timestampRaw = value;
    if (key === 'v1' && !signatureHex) signatureHex = value;
  }

  if (!timestampRaw || !/^\d+$/.test(timestampRaw) || !signatureHex || !HEX_SHA256_PATTERN.test(signatureHex)) {
    throw new AppError('Invalid X-Signature header format', 401, 'INVALID_SIGNATURE');
  }

  const timestamp = Number(timestampRaw);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new AppError('Invalid webhook timestamp', 401, 'INVALID_SIGNATURE');
  }

  return { timestamp, signatureHex };
}

export function verifyWebhookSignature({
  headerValue,
  rawBody,
  secret,
  toleranceSeconds,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  const { timestamp, signatureHex } = parseSignatureHeader(headerValue);

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw new AppError('Webhook timestamp outside allowed tolerance', 401, 'STALE_WEBHOOK_TIMESTAMP');
  }

  const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
  const expectedHex = crypto.createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(signatureHex, 'hex');

  if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    throw new AppError('Invalid webhook signature', 401, 'INVALID_SIGNATURE');
  }

  return { timestamp };
}
