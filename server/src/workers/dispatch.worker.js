import { Worker } from 'bullmq';
import { env } from '../config/env.js';
import { disconnectDatabase } from '../config/prisma.js';
import { disconnectRedis } from '../config/redis.js';
import { logger } from '../utils/logger.js';
import {
  DISPATCH_QUEUE_NAME,
  JOB_DISPATCH_ORDER,
  JOB_EXPIRE_OFFER,
  closeDispatchQueue,
  createBullMqConnectionOptions,
} from '../queues/dispatch.queue.js';
import { processDispatchOrderJob, processOfferExpiryJob } from '../modules/dispatch/dispatch.service.js';
import { startOutboxRelay } from './outboxRelay.js';

let worker = null;
let stopRelay = null;
let isShuttingDown = false;

async function handleJob(job) {
  if (job.name === JOB_DISPATCH_ORDER) {
    return processDispatchOrderJob(job.data);
  }
  if (job.name === JOB_EXPIRE_OFFER) {
    return processOfferExpiryJob(job.data);
  }
  logger.warn('dispatch_unknown_job', { jobName: job.name, jobId: job.id });
  return { outcome: 'ignored' };
}

async function shutdown(exitCode = 0) {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  try {
    if (stopRelay) {
      await stopRelay();
    }
    if (worker) {
      await worker.close();
    }
    await closeDispatchQueue();
    await Promise.allSettled([disconnectRedis(), disconnectDatabase()]);
    console.log('Dispatch worker stopped.');
    process.exit(exitCode);
  } catch (error) {
    logger.error('Dispatch worker shutdown failed', { code: error?.code });
    process.exit(1);
  }
}

async function start() {
  worker = new Worker(DISPATCH_QUEUE_NAME, handleJob, {
    connection: createBullMqConnectionOptions(),
    concurrency: env.dispatchConcurrency,
  });

  worker.on('failed', (job, error) => {
    logger.error('dispatch_job_failed', {
      jobId: job?.id,
      jobName: job?.name,
      attemptsMade: job?.attemptsMade,
      code: error?.code || 'JOB_ERROR',
    });
  });

  worker.on('error', (error) => {
    logger.error('dispatch_worker_error', { code: error?.code || 'WORKER_ERROR' });
  });

  stopRelay = startOutboxRelay();
  console.log('Dispatch worker running');
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
process.on('unhandledRejection', () => {
  logger.error('Dispatch worker unhandled rejection');
  void shutdown(1);
});
process.on('uncaughtException', (error) => {
  logger.error('Dispatch worker uncaught exception', { code: error?.code });
  void shutdown(1);
});

start().catch((error) => {
  logger.error('Dispatch worker failed to start', { code: error?.code });
  process.exit(1);
});
