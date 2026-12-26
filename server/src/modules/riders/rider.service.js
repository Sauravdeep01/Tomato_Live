import { prisma } from '../../config/prisma.js';
import { redis, connectRedis } from '../../config/redis.js';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';
import { broadcastRiderLocationToActiveOrders } from '../../sockets/tracking.socket.js';

export const RIDERS_GEO_KEY = 'riders:geo';
const RIDER_META_PREFIX = 'riders:meta:';
const OFFLINE_THRESHOLD_MS = env.riderOfflineSeconds * 1000;
const META_TTL_SECONDS = Math.max(env.riderOfflineSeconds * 3, 180);

function riderMetaKey(riderId) {
  return `${RIDER_META_PREFIX}${riderId}`;
}

export function isLocationFresh(updatedAtMs, nowMs = Date.now()) {
  return Number.isFinite(updatedAtMs) && updatedAtMs > 0 && nowMs - updatedAtMs <= OFFLINE_THRESHOLD_MS;
}

function wrapRedisError() {
  return new AppError('Location service temporarily unavailable', 503, 'REDIS_UNAVAILABLE');
}

export async function updateRiderLocation({ riderId, lat, lng, user }) {
  if (!user.riderId || user.riderId !== riderId) {
    throw new AppError('Riders can only update their own location', 403, 'FORBIDDEN');
  }

  const rider = await prisma.rider.findUnique({
    where: { id: riderId },
    select: {
      id: true,
      status: true,
      capacity: true,
      activeLoad: true,
      user: { select: { isActive: true } },
    },
  });

  if (!rider) {
    throw new AppError('Rider not found', 404, 'RIDER_NOT_FOUND');
  }

  if (!rider.user.isActive) {
    throw new AppError('Rider account is inactive', 403, 'FORBIDDEN');
  }

  const now = new Date();
  const updatedAtMs = now.getTime();
  const metaKey = riderMetaKey(riderId);

  try {
    await connectRedis();
    const results = await redis
      .multi()
      .geoadd(RIDERS_GEO_KEY, lng, lat, riderId)
      .hset(metaKey, 'lat', String(lat), 'lng', String(lng), 'updatedAt', String(updatedAtMs))
      .expire(metaKey, META_TTL_SECONDS)
      .exec();

    if (!results || results.some(([err]) => Boolean(err))) {
      throw wrapRedisError();
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw wrapRedisError();
  }

  const nextStatus = rider.status === 'OFFLINE' ? 'AVAILABLE' : rider.status;

  await prisma.$transaction([
    prisma.rider.update({
      where: { id: riderId },
      data: {
        lastLat: lat,
        lastLng: lng,
        lastLocationAt: now,
        status: nextStatus,
      },
    }),
    prisma.riderLocation.create({
      data: {
        riderId,
        lat,
        lng,
        recordedAt: now,
      },
    }),
  ]);

  broadcastRiderLocationToActiveOrders({
    riderId,
    lat,
    lng,
    updatedAt: now,
  }).catch(() => {});

  return {
    riderId,
    lat,
    lng,
    status: nextStatus.toLowerCase(),
    updatedAt: now.toISOString(),
    online: true,
  };
}

export async function getRiderLocation(riderId, nowMs = Date.now()) {
  let meta;
  try {
    await connectRedis();
    meta = await redis.hgetall(riderMetaKey(riderId));
  } catch {
    throw wrapRedisError();
  }

  if (!meta || !meta.updatedAt) {
    return { riderId, online: false, stale: true, lat: null, lng: null, updatedAt: null };
  }

  const updatedAtMs = Number(meta.updatedAt);
  const lat = Number(meta.lat);
  const lng = Number(meta.lng);

  if (!isLocationFresh(updatedAtMs, nowMs) || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return {
      riderId,
      online: false,
      stale: true,
      lat: null,
      lng: null,
      updatedAt: Number.isFinite(updatedAtMs) && updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : null,
    };
  }

  return {
    riderId,
    online: true,
    stale: false,
    lat,
    lng,
    updatedAt: new Date(updatedAtMs).toISOString(),
  };
}

export async function findNearbyEligibleRiders({
  lat,
  lng,
  radiusKm = env.riderGeoSearchRadiusKm,
  limit = 20,
  excludeRiderIds = [],
  includeBusyWithCapacity = false,
  nowMs = Date.now(),
}) {
  const excluded = new Set(excludeRiderIds);
  const fetchCount = Math.min(Math.max(limit * 4, 50), 500);

  let rawCandidates;
  try {
    await connectRedis();
    rawCandidates = await redis.geosearch(
      RIDERS_GEO_KEY,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusKm,
      'km',
      'WITHDIST',
      'WITHCOORD',
      'ASC',
      'COUNT',
      fetchCount,
    );
  } catch {
    throw wrapRedisError();
  }

  if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
    return [];
  }

  const metaPipe = redis.pipeline();
  for (const entry of rawCandidates) {
    const [riderId] = entry;
    metaPipe.hmget(riderMetaKey(riderId), 'lat', 'lng', 'updatedAt');
  }

  let metaResults;
  try {
    metaResults = await metaPipe.exec();
  } catch {
    throw wrapRedisError();
  }

  const freshCandidates = [];
  const staleRiderIds = [];

  for (let i = 0; i < rawCandidates.length; i++) {
    const [riderId, distanceKmRaw, coord] = rawCandidates[i];
    const [err, values] = metaResults[i] || [];
    const metaLat = values ? Number(values[0]) : NaN;
    const metaLng = values ? Number(values[1]) : NaN;
    const updatedAtMs = values ? Number(values[2]) : NaN;

    if (err || !isLocationFresh(updatedAtMs, nowMs)) {
      staleRiderIds.push(riderId);
      continue;
    }

    if (excluded.has(riderId)) {
      continue;
    }

    const distanceKm = Number(distanceKmRaw);
    freshCandidates.push({
      riderId,
      distanceKm,
      distanceMeters: Math.round(distanceKm * 1000),
      lat: Number.isFinite(metaLat) ? metaLat : Number(coord?.[1]),
      lng: Number.isFinite(metaLng) ? metaLng : Number(coord?.[0]),
      updatedAt: new Date(updatedAtMs).toISOString(),
    });
  }

  if (staleRiderIds.length > 0) {
    redis.zrem(RIDERS_GEO_KEY, ...staleRiderIds).catch(() => {});
  }

  if (freshCandidates.length === 0) {
    return [];
  }

  const cutoff = new Date(nowMs - OFFLINE_THRESHOLD_MS);
  const allowedStatuses = includeBusyWithCapacity ? ['AVAILABLE', 'BUSY'] : ['AVAILABLE'];

  const dbRiders = await prisma.rider.findMany({
    where: {
      id: { in: freshCandidates.map((c) => c.riderId) },
      status: { in: allowedStatuses },
      lastLocationAt: { gte: cutoff },
      user: { isActive: true },
    },
    select: {
      id: true,
      status: true,
      capacity: true,
      activeLoad: true,
    },
  });

  const dbMap = new Map(dbRiders.map((r) => [r.id, r]));
  const eligible = [];

  for (const candidate of freshCandidates) {
    const dbRider = dbMap.get(candidate.riderId);
    if (!dbRider || dbRider.activeLoad >= dbRider.capacity) {
      continue;
    }

    eligible.push({
      ...candidate,
      status: dbRider.status.toLowerCase(),
      capacity: dbRider.capacity,
      activeLoad: dbRider.activeLoad,
      availableSlots: dbRider.capacity - dbRider.activeLoad,
      online: true,
    });

    if (eligible.length >= limit) {
      break;
    }
  }

  return eligible;
}
