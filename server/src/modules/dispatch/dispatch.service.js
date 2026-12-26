import { prisma } from '../../config/prisma.js';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import { findNearbyEligibleRiders } from '../riders/rider.service.js';
import { enqueueDispatchOrderJob, enqueueOfferExpiryJob } from '../../queues/dispatch.queue.js';
import { computeDemandSnapshot, rankEligibleRidersWithSurge } from './surge.service.js';

export function rankEligibleRiders(candidates, surgeMultiplier = 1) {
  return rankEligibleRidersWithSurge(candidates, surgeMultiplier);
}

function computeRetryDelayMs(nextAttemptNumber) {
  return Math.min(env.dispatchRetryDelayMs * nextAttemptNumber, 60_000);
}

export async function processDispatchOrderJob(
  { orderId, attemptNumber = 1, excludedRiderIds = [] },
  deps = {},
) {
  const db = deps.prisma ?? prisma;
  const findRiders = deps.findNearbyEligibleRiders ?? findNearbyEligibleRiders;
  const scheduleDispatch = deps.enqueueDispatchOrderJob ?? enqueueDispatchOrderJob;
  const scheduleExpiry = deps.enqueueOfferExpiryJob ?? enqueueOfferExpiryJob;
  const now = deps.now ? deps.now() : new Date();
  const offerTtlMs = (deps.offerTtlSeconds ?? env.dispatchOfferTtlSeconds) * 1000;
  const maxRetries = deps.maxRetries ?? env.dispatchMaxRetries;

  const order = await db.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      restaurant: { select: { lat: true, lng: true } },
      assignments: {
        where: { status: { in: ['ASSIGNED', 'PICKED_UP'] } },
        select: { id: true },
        take: 1,
      },
      offers: {
        where: { status: 'PENDING' },
        select: { id: true, riderId: true, expiresAt: true },
        take: 1,
      },
    },
  });

  if (!order || order.status !== 'READY') {
    return { outcome: 'skipped', reason: 'order_not_ready', orderId };
  }

  if (order.assignments.length > 0) {
    return { outcome: 'skipped', reason: 'already_assigned', orderId };
  }

  const excludedSet = new Set(excludedRiderIds);
  const existingPending = order.offers[0];

  if (existingPending) {
    if (existingPending.expiresAt > now) {
      return {
        outcome: 'skipped',
        reason: 'pending_offer_exists',
        orderId,
        offerId: existingPending.id,
      };
    }

    const expired = await db.dispatchOffer.updateMany({
      where: { id: existingPending.id, status: 'PENDING', expiresAt: { lte: now } },
      data: { status: 'EXPIRED', respondedAt: now },
    });

    if (expired.count === 1) {
      excludedSet.add(existingPending.riderId);
    }
  }

  const candidates = await findRiders({
    lat: order.restaurant.lat,
    lng: order.restaurant.lng,
    excludeRiderIds: Array.from(excludedSet),
    includeBusyWithCapacity: false,
    nowMs: now.getTime(),
  });

  const demandFn = deps.computeDemandSnapshot ?? computeDemandSnapshot;
  const { surgeMultiplier } = await demandFn({ db, nowMs: now.getTime() });
  const ranked = rankEligibleRidersWithSurge(candidates, surgeMultiplier);

  if (ranked.length === 0) {
    if (attemptNumber < maxRetries) {
      const nextAttempt = attemptNumber + 1;
      const delayMs = computeRetryDelayMs(nextAttempt);
      await scheduleDispatch({
        orderId,
        attemptNumber: nextAttempt,
        excludedRiderIds: [],
        delayMs,
      });

      logger.info('dispatch_retry_scheduled', { orderId, attemptNumber: nextAttempt, delayMs });
      return { outcome: 'retry_scheduled', orderId, attemptNumber: nextAttempt, delayMs };
    }

    logger.warn('dispatch_exhausted', { orderId, attempts: attemptNumber });
    return { outcome: 'exhausted', orderId, attempts: attemptNumber };
  }

  const chosen = ranked[0];
  const expiresAt = new Date(now.getTime() + offerTtlMs);
  const rankingScore = chosen.rankingScore;

  let createdOffer;
  try {
    createdOffer = await db.$transaction(async (tx) => {
      const activeAssignment = await tx.orderAssignment.findFirst({
        where: { orderId, status: { in: ['ASSIGNED', 'PICKED_UP'] } },
        select: { id: true },
      });

      if (activeAssignment) {
        return null;
      }

      const offer = await tx.dispatchOffer.create({
        data: {
          orderId,
          riderId: chosen.riderId,
          status: 'PENDING',
          distanceMeters: chosen.distanceMeters,
          rankingScore,
          surgeMultiplier,
          attemptNumber,
          expiresAt,
        },
        select: {
          id: true,
          orderId: true,
          riderId: true,
          expiresAt: true,
          distanceMeters: true,
          rankingScore: true,
          surgeMultiplier: true,
        },
      });

      await tx.order.update({
        where: { id: orderId },
        data: { dispatchAttempts: { increment: 1 } },
      });

      return offer;
    });
  } catch (error) {
    if (error?.code === 'P2002') {
      return { outcome: 'skipped', reason: 'concurrent_offer_created', orderId };
    }
    throw error;
  }

  if (!createdOffer) {
    return { outcome: 'skipped', reason: 'already_assigned', orderId };
  }

  await scheduleExpiry({
    offerId: createdOffer.id,
    orderId: createdOffer.orderId,
    delayMs: offerTtlMs,
  });

  logger.info('dispatch_offer_created', {
    orderId: createdOffer.orderId,
    offerId: createdOffer.id,
    riderId: createdOffer.riderId,
    distanceMeters: createdOffer.distanceMeters,
    attemptNumber,
  });

  return {
    outcome: 'offered',
    orderId: createdOffer.orderId,
    offerId: createdOffer.id,
    riderId: createdOffer.riderId,
    distanceMeters: createdOffer.distanceMeters,
    expiresAt: createdOffer.expiresAt.toISOString(),
  };
}

export async function processOfferExpiryJob({ offerId, orderId }, deps = {}) {
  const db = deps.prisma ?? prisma;
  const scheduleDispatch = deps.enqueueDispatchOrderJob ?? enqueueDispatchOrderJob;
  const now = deps.now ? deps.now() : new Date();

  const offer = await db.dispatchOffer.findUnique({
    where: { id: offerId },
    select: {
      id: true,
      orderId: true,
      riderId: true,
      status: true,
      attemptNumber: true,
      expiresAt: true,
    },
  });

  if (!offer || offer.status !== 'PENDING' || offer.expiresAt > now) {
    return { outcome: 'skipped', reason: 'offer_not_expirable', offerId };
  }

  const updateResult = await db.dispatchOffer.updateMany({
    where: { id: offerId, status: 'PENDING', expiresAt: { lte: now } },
    data: { status: 'EXPIRED', respondedAt: now },
  });

  if (updateResult.count !== 1) {
    return { outcome: 'skipped', reason: 'already_processed', offerId };
  }

  const targetOrderId = orderId ?? offer.orderId;
  const order = await db.order.findUnique({
    where: { id: targetOrderId },
    select: {
      status: true,
      assignments: {
        where: { status: { in: ['ASSIGNED', 'PICKED_UP'] } },
        select: { id: true },
        take: 1,
      },
      offers: {
        where: { status: { in: ['REJECTED', 'EXPIRED'] }, attemptNumber: offer.attemptNumber },
        select: { riderId: true },
      },
    },
  });

  if (!order || order.status !== 'READY' || order.assignments.length > 0) {
    return { outcome: 'expired_only', offerId, orderId: targetOrderId };
  }

  const excludedRiderIds = Array.from(new Set(order.offers.map((o) => o.riderId)));
  await scheduleDispatch({
    orderId: targetOrderId,
    attemptNumber: offer.attemptNumber,
    excludedRiderIds,
    delayMs: 0,
    jobSuffix: `after-${offerId}`,
  });

  logger.info('dispatch_offer_expired', {
    offerId,
    orderId: targetOrderId,
    riderId: offer.riderId,
  });

  return {
    outcome: 'expired_and_redispatched',
    offerId,
    orderId: targetOrderId,
    excludedRiderIds,
  };
}

export async function rejectOfferAndRedispatch({ offerId, riderId }, deps = {}) {
  const db = deps.prisma ?? prisma;
  const scheduleDispatch = deps.enqueueDispatchOrderJob ?? enqueueDispatchOrderJob;
  const now = deps.now ? deps.now() : new Date();

  const offer = await db.dispatchOffer.findUnique({
    where: { id: offerId },
    select: { id: true, orderId: true, riderId: true, status: true, attemptNumber: true },
  });

  if (!offer || offer.riderId !== riderId || offer.status !== 'PENDING') {
    return { outcome: 'skipped', reason: 'offer_not_rejectable', offerId };
  }

  const updateResult = await db.dispatchOffer.updateMany({
    where: { id: offerId, riderId, status: 'PENDING' },
    data: { status: 'REJECTED', respondedAt: now },
  });

  if (updateResult.count !== 1) {
    return { outcome: 'skipped', reason: 'already_processed', offerId };
  }

  const order = await db.order.findUnique({
    where: { id: offer.orderId },
    select: {
      status: true,
      assignments: {
        where: { status: { in: ['ASSIGNED', 'PICKED_UP'] } },
        select: { id: true },
        take: 1,
      },
      offers: {
        where: { status: { in: ['REJECTED', 'EXPIRED'] }, attemptNumber: offer.attemptNumber },
        select: { riderId: true },
      },
    },
  });

  if (!order || order.status !== 'READY' || order.assignments.length > 0) {
    return { outcome: 'rejected_only', offerId, orderId: offer.orderId };
  }

  const excludedRiderIds = Array.from(new Set(order.offers.map((o) => o.riderId)));
  await scheduleDispatch({
    orderId: offer.orderId,
    attemptNumber: offer.attemptNumber,
    excludedRiderIds,
    delayMs: 0,
    jobSuffix: `after-${offerId}`,
  });

  logger.info('dispatch_offer_rejected', { offerId, orderId: offer.orderId, riderId });

  return {
    outcome: 'rejected_and_redispatched',
    offerId,
    orderId: offer.orderId,
    excludedRiderIds,
  };
}
