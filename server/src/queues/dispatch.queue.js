import { Queue } from 'bullmq';
import { env } from '../config/env.js';

export const DISPATCH_QUEUE_NAME = 'order-dispatch';
export const JOB_DISPATCH_ORDER = 'dispatch-order';
export const JOB_EXPIRE_OFFER = 'expire-offer';

let queueInstance = null;

export function createBullMqConnectionOptions() {
  return {
    host: env.redisHost,
    port: env.redisPort,
    ...(env.redisPassword ? { password: env.redisPassword } : {}),
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };
}

export function getDispatchQueue() {
  if (!queueInstance) {
    queueInstance = new Queue(DISPATCH_QUEUE_NAME, {
      connection: createBullMqConnectionOptions(),
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 1_000,
        },
        removeOnComplete: { age: 3600, count: 1000 },
        removeOnFail: { age: 86_400, count: 5000 },
      },
    });
  }
  return queueInstance;
}

export async function enqueueDispatchOrderJob({
  orderId,
  attemptNumber = 1,
  excludedRiderIds = [],
  delayMs = 0,
  jobSuffix = '',
}) {
  const queue = getDispatchQueue();
  const safeSuffix = jobSuffix ? `:${jobSuffix}` : '';
  const jobId = `dispatch:${orderId}:a${attemptNumber}${safeSuffix}`;

  const job = await queue.add(
    JOB_DISPATCH_ORDER,
    { orderId, attemptNumber, excludedRiderIds },
    {
      jobId,
      delay: Math.max(0, delayMs),
    },
  );

  return job;
}

export async function enqueueOfferExpiryJob({
  offerId,
  orderId,
  delayMs = env.dispatchOfferTtlSeconds * 1000,
}) {
  const queue = getDispatchQueue();
  const jobId = `expire-offer:${offerId}`;

  const job = await queue.add(
    JOB_EXPIRE_OFFER,
    { offerId, orderId },
    {
      jobId,
      delay: Math.max(0, delayMs),
    },
  );

  return job;
}

export async function closeDispatchQueue() {
  if (!queueInstance) {
    return;
  }
  await queueInstance.close();
  queueInstance = null;
}
