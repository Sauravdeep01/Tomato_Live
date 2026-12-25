import { prisma } from '../config/prisma.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { enqueueDispatchOrderJob } from '../queues/dispatch.queue.js';

const MAX_OUTBOX_ATTEMPTS = 10;
const STALE_PROCESSING_MS = 60_000;

export async function claimPendingOutboxEvents({
  db = prisma,
  batchSize = env.outboxBatchSize,
  now = new Date(),
} = {}) {
  const staleBefore = new Date(now.getTime() - STALE_PROCESSING_MS);

  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`
      SELECT "id", "event_type" AS "eventType", "payload", "attempts"
      FROM "outbox_events"
      WHERE (
        "status" = 'PENDING' AND "available_at" <= ${now}
      ) OR (
        "status" = 'PROCESSING' AND "updated_at" <= ${staleBefore}
      )
      ORDER BY "created_at" ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `;

    if (!rows || rows.length === 0) {
      return [];
    }

    const ids = rows.map((row) => row.id);
    await tx.outboxEvent.updateMany({
      where: { id: { in: ids } },
      data: {
        status: 'PROCESSING',
        attempts: { increment: 1 },
        updatedAt: now,
      },
    });

    return rows.map((row) => ({ ...row, attempts: row.attempts + 1 }));
  });
}

export async function publishOutboxBatch(deps = {}) {
  const db = deps.prisma ?? prisma;
  const enqueue = deps.enqueueDispatchOrderJob ?? enqueueDispatchOrderJob;
  const now = deps.now ? deps.now() : new Date();
  const events = await claimPendingOutboxEvents({ db, batchSize: deps.batchSize, now });

  let published = 0;
  let failed = 0;

  for (const event of events) {
    try {
      if (event.eventType === 'order.ready') {
        await enqueue({
          orderId: event.payload.orderId,
          attemptNumber: 1,
        });
      }

      await db.outboxEvent.update({
        where: { id: event.id },
        data: { status: 'PUBLISHED', publishedAt: new Date(), lastError: null },
      });
      published += 1;
    } catch (error) {
      failed += 1;
      const exhausted = event.attempts >= MAX_OUTBOX_ATTEMPTS;
      const backoffMs = Math.min(30_000, 1_000 * 2 ** Math.min(event.attempts, 5));

      await db.outboxEvent.update({
        where: { id: event.id },
        data: {
          status: exhausted ? 'FAILED' : 'PENDING',
          availableAt: new Date(Date.now() + backoffMs),
          lastError: error?.code || 'PUBLISH_ERROR',
        },
      });

      logger.error('outbox_publish_failed', {
        eventId: event.id,
        eventType: event.eventType,
        attempts: event.attempts,
        exhausted,
        code: error?.code || 'PUBLISH_ERROR',
      });
    }
  }

  return { claimed: events.length, published, failed };
}

export function startOutboxRelay({ intervalMs = env.outboxPollIntervalMs } = {}) {
  let stopped = false;
  let running = false;
  let timer = null;

  async function tick() {
    if (stopped || running) {
      return;
    }
    running = true;
    try {
      await publishOutboxBatch();
    } catch (error) {
      logger.error('outbox_relay_error', { code: error?.code || 'RELAY_ERROR' });
    } finally {
      running = false;
    }
  }

  timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();

  void tick();

  return async function stopOutboxRelay() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    while (running) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
}
