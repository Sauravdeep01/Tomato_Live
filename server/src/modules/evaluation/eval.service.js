import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import { prisma } from '../../config/prisma.js';
import { redis, connectRedis } from '../../config/redis.js';
import { env } from '../../config/env.js';
import { signAccessToken } from '../../utils/jwt.js';
import { logger } from '../../utils/logger.js';
import { RIDERS_GEO_KEY } from '../riders/rider.service.js';

const RIDER_META_PREFIX = 'riders:meta:';
const META_TTL_SECONDS = Math.max(env.riderOfflineSeconds * 3, 180);

function jitterCoord(base, index, spread = 0.002) {
  const angle = (index * 137.5 * Math.PI) / 180;
  const radius = spread * (0.2 + (index % 5) * 0.2);
  return {
    lat: Number((base.lat + Math.sin(angle) * radius).toFixed(6)),
    lng: Number((base.lng + Math.cos(angle) * radius).toFixed(6)),
  };
}

export async function createEvaluationActors({
  riders: riderCount,
  restaurants: restaurantCount,
  customers: customerCount,
  near,
  rider_capacity: riderCapacity,
}) {
  const batchTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const passwordHash = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 4);
  const now = new Date();
  const updatedAtMs = now.getTime();

  const riders = [];
  const restaurants = [];
  const customers = [];
  const redisRiderEntries = [];

  for (let i = 0; i < riderCount; i++) {
    const coords = jitterCoord(near, i + 1);
    const user = await prisma.user.create({
      data: {
        email: `eval-rider-${batchTag}-${i}@eval.tomatolive.local`,
        passwordHash,
        name: `Eval Rider ${i + 1}`,
        role: 'RIDER',
        riderProfile: {
          create: {
            capacity: riderCapacity,
            activeLoad: 0,
            status: 'AVAILABLE',
            lastLat: coords.lat,
            lastLng: coords.lng,
            lastLocationAt: now,
            vehicleType: 'bike',
          },
        },
      },
      select: {
        id: true,
        role: true,
        riderProfile: { select: { id: true, capacity: true } },
      },
    });

    const riderId = user.riderProfile.id;
    redisRiderEntries.push({ riderId, lat: coords.lat, lng: coords.lng });
    riders.push({
      id: riderId,
      token: signAccessToken({ userId: user.id, role: user.role }),
      capacity: user.riderProfile.capacity,
    });
  }

  for (let i = 0; i < restaurantCount; i++) {
    const coords = jitterCoord(near, i + 11, 0.0015);
    const user = await prisma.user.create({
      data: {
        email: `eval-rest-${batchTag}-${i}@eval.tomatolive.local`,
        passwordHash,
        name: `Eval Restaurant Owner ${i + 1}`,
        role: 'RESTAURANT',
        restaurantProfile: {
          create: {
            name: `Eval Restaurant ${i + 1}`,
            address: 'Evaluation Zone',
            lat: coords.lat,
            lng: coords.lng,
            isOpen: true,
            avgPrepMinutes: 15,
          },
        },
      },
      select: {
        id: true,
        role: true,
        restaurantProfile: { select: { id: true } },
      },
    });

    restaurants.push({
      id: user.restaurantProfile.id,
      token: signAccessToken({ userId: user.id, role: user.role }),
    });
  }

  for (let i = 0; i < customerCount; i++) {
    const coords = jitterCoord(near, i + 21, 0.003);
    const user = await prisma.user.create({
      data: {
        email: `eval-cust-${batchTag}-${i}@eval.tomatolive.local`,
        passwordHash,
        name: `Eval Customer ${i + 1}`,
        role: 'CUSTOMER',
        customerProfile: {
          create: {
            defaultAddress: 'Evaluation Address',
            defaultLat: coords.lat,
            defaultLng: coords.lng,
          },
        },
      },
      select: {
        id: true,
        role: true,
        customerProfile: { select: { id: true } },
      },
    });

    customers.push({
      id: user.customerProfile.id,
      token: signAccessToken({ userId: user.id, role: user.role }),
    });
  }

  if (redisRiderEntries.length > 0) {
    try {
      await connectRedis();
      const multi = redis.multi();
      for (const entry of redisRiderEntries) {
        const metaKey = `${RIDER_META_PREFIX}${entry.riderId}`;
        multi.geoadd(RIDERS_GEO_KEY, entry.lng, entry.lat, entry.riderId);
        multi.hset(
          metaKey,
          'lat',
          String(entry.lat),
          'lng',
          String(entry.lng),
          'updatedAt',
          String(updatedAtMs),
        );
        multi.expire(metaKey, META_TTL_SECONDS);
      }
      await multi.exec();
    } catch (error) {
      logger.warn('eval_redis_seed_skipped', { code: error?.code || 'REDIS_UNAVAILABLE' });
    }
  }

  return { riders, restaurants, customers };
}
