import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { prisma, disconnectDatabase } from '../src/config/prisma.js';
import { redis, checkRedisConnection, disconnectRedis } from '../src/config/redis.js';
import { setRateLimitStore } from '../src/middleware/rateLimit.js';
import { createRedisRateLimitStore } from '../src/middleware/redisRateLimitStore.js';
import { processDispatchOrderJob, processOfferExpiryJob } from '../src/modules/dispatch/dispatch.service.js';
import { calculateSurgeMultiplier, rankEligibleRidersWithSurge } from '../src/modules/dispatch/surge.service.js';
import { calculateOrderEta } from '../src/modules/tracking/eta.service.js';

const app = createApp();
const runId = `${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
const createdOrderIds = [];
const createdUserEmails = [];

let redisAvailable = false;

function signWebhook(rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = crypto
    .createHmac('sha256', env.paymentWebhookSecret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

async function cleanupEvalActors(evalBody) {
  const riderIds = (evalBody.riders || []).map((r) => r.id);
  const restIds = (evalBody.restaurants || []).map((r) => r.id);
  const custIds = (evalBody.customers || []).map((c) => c.id);

  if (custIds.length || restIds.length) {
    await prisma.order.deleteMany({
      where: {
        OR: [{ customerId: { in: custIds } }, { restaurantId: { in: restIds } }],
      },
    });
  }

  const userIds = [];
  if (riderIds.length) {
    const rs = await prisma.rider.findMany({ where: { id: { in: riderIds } }, select: { userId: true } });
    userIds.push(...rs.map((r) => r.userId));
  }
  if (restIds.length) {
    const rs = await prisma.restaurant.findMany({ where: { id: { in: restIds } }, select: { userId: true } });
    userIds.push(...rs.map((r) => r.userId));
  }
  if (custIds.length) {
    const cs = await prisma.customer.findMany({ where: { id: { in: custIds } }, select: { userId: true } });
    userIds.push(...cs.map((c) => c.userId));
  }
  if (userIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  }
}

beforeAll(async () => {
  process.env.ENABLE_EVAL_ENDPOINTS = 'false';
  setRateLimitStore(null);
  try {
    await checkRedisConnection();
    redisAvailable = true;
  } catch {
    redisAvailable = false;
  }
});

afterAll(async () => {
  setRateLimitStore(createRedisRateLimitStore(redis));
  if (createdOrderIds.length > 0) {
    await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: createdOrderIds } } });
    await prisma.paymentEvent.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
  }
  if (createdUserEmails.length > 0) {
    await prisma.user.deleteMany({ where: { email: { in: createdUserEmails } } });
  }
  await Promise.allSettled([disconnectRedis(), disconnectDatabase()]);
});

describe('Tomato Live Phase 11 Integration Suite', () => {
  let evalActors = null;
  let adminToken = null;
  let fullFlowOrderId = null;

  afterAll(async () => {
    if (evalActors) {
      await cleanupEvalActors(evalActors);
    }
  });

  test('Evaluation endpoint is disabled when ENABLE_EVAL_ENDPOINTS=false', async () => {
    process.env.ENABLE_EVAL_ENDPOINTS = 'false';
    const res = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });
    expect(res.status).toBe(404);
  });

  test('POST /api/eval/actors creates actors with exact challenge structure and valid JWTs', async () => {
    process.env.ENABLE_EVAL_ENDPOINTS = 'true';
    const res = await request(app).post('/api/eval/actors').send({
      riders: 3,
      restaurants: 1,
      customers: 2,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });

    expect(res.status).toBe(201);
    expect(res.body.riders).toHaveLength(3);
    expect(res.body.restaurants).toHaveLength(1);
    expect(res.body.customers).toHaveLength(2);
    for (const r of res.body.riders) {
      expect(typeof r.id).toBe('string');
      expect(typeof r.token).toBe('string');
      expect(r.capacity).toBe(2);
    }
    evalActors = res.body;

    // Verify generated JWT works on /api/auth/me
    const me = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${evalActors.customers[0].token}`);
    expect(me.status).toBe(200);
    expect(me.body.user.role).toBe('customer');
    expect(me.body.user.customerId).toBe(evalActors.customers[0].id);
  });

  test('Full order-to-delivery flow with idempotency, payment webhook, dispatch, offers, tracking, and support', async () => {
    const cust = evalActors.customers[0];
    const rest = evalActors.restaurants[0];
    const rider1 = evalActors.riders[0];
    const rider2 = evalActors.riders[1];
    const idemKey = `jest-idem-${runId}`;

    // 1. Order creation with backend total & idempotency
    const orderPayload = {
      restaurantId: rest.id,
      items: [{ name: 'Paneer Bowl', quantity: 2, unitPrice: 125 }],
      total: 1, // spoofed total ignored
      deliveryLat: 28.62,
      deliveryLng: 77.21,
    };
    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', idemKey)
      .send(orderPayload);
    expect(createRes.status).toBe(201);
    expect(createRes.body.order.id).toBeDefined();
    expect(createRes.body.order.status).toBe('PLACED');
    expect(createRes.body.order.total).toBe(250);
    fullFlowOrderId = createRes.body.order.id;
    createdOrderIds.push(fullFlowOrderId);

    // Idempotent replay
    const replayRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', idemKey)
      .send(orderPayload);
    expect(replayRes.status).toBe(201);
    expect(replayRes.body.order.id).toBe(fullFlowOrderId);
    expect(replayRes.headers['x-idempotent-replay']).toBe('true');

    // Cannot accept before payment
    const unpaidAccept = await request(app)
      .post(`/api/orders/${fullFlowOrderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);
    expect(unpaidAccept.body.error.code).toBe('PAYMENT_REQUIRED');

    // 2. Payment webhook (bad sig rejected, valid accepted, duplicate ignored)
    const evtId = `evt_jest_${runId}`;
    const rawPay = JSON.stringify({
      id: evtId,
      type: 'payment.succeeded',
      data: { order_id: fullFlowOrderId, amount: 250 },
    });
    const badSig = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', 't=123,v1=0000')
      .send(rawPay);
    expect(badSig.status).toBe(401);

    const goodPay = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(rawPay))
      .send(rawPay);
    expect(goodPay.status).toBe(200);
    expect(goodPay.body.duplicate).toBe(false);

    const dupPay = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(rawPay))
      .send(rawPay);
    expect(dupPay.status).toBe(200);
    expect(dupPay.body.duplicate).toBe(true);

    // 3. Restaurant accepts & marks READY (writes outbox event)
    expect(
      (
        await request(app)
          .post(`/api/orders/${fullFlowOrderId}/status`)
          .set('Authorization', `Bearer ${rest.token}`)
          .send({ status: 'ACCEPTED' })
      ).status,
    ).toBe(200);

    expect(
      (
        await request(app)
          .post(`/api/orders/${fullFlowOrderId}/status`)
          .set('Authorization', `Bearer ${rest.token}`)
          .send({ status: 'READY' })
      ).status,
    ).toBe(200);

    const outbox = await prisma.outboxEvent.findMany({ where: { aggregateId: fullFlowOrderId } });
    expect(outbox).toHaveLength(1);
    expect(outbox[0].eventType).toBe('order.ready');

    // 4. Dispatch offer + expiry -> next rider + GET /api/riders/:id/offers
    const baseNow = new Date();
    const offerRes1 = await processDispatchOrderJob(
      { orderId: fullFlowOrderId, attemptNumber: 1 },
      {
        findNearbyEligibleRiders: async ({ excludeRiderIds = [] }) =>
          [
            { riderId: rider1.id, distanceMeters: 150, capacity: 2, activeLoad: 0, availableSlots: 2 },
            { riderId: rider2.id, distanceMeters: 400, capacity: 2, activeLoad: 0, availableSlots: 2 },
          ].filter((r) => !excludeRiderIds.includes(r.riderId)),
        enqueueDispatchOrderJob: async () => {},
        enqueueOfferExpiryJob: async () => {},
        computeDemandSnapshot: async () => ({ surgeMultiplier: 1 }),
        now: () => baseNow,
      },
    );
    expect(offerRes1.outcome).toBe('offered');
    expect(offerRes1.riderId).toBe(rider1.id);

    const listOffers = await request(app)
      .get(`/api/riders/${rider1.id}/offers`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(listOffers.status).toBe(200);
    expect(listOffers.body.offers).toHaveLength(1);
    expect(listOffers.body.offers[0].offer_id).toBe(offerRes1.offerId);
    expect(listOffers.body.offers[0].order_id).toBe(fullFlowOrderId);

    // Accept + repeated idempotent accept
    const accept1 = await request(app)
      .post(`/api/riders/${rider1.id}/offers/${offerRes1.offerId}/accept`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(accept1.status).toBe(200);
    expect(accept1.body.accepted).toBe(true);
    expect(accept1.body.duplicate).toBe(false);

    const acceptDup = await request(app)
      .post(`/api/riders/${rider1.id}/offers/${offerRes1.offerId}/accept`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(acceptDup.status).toBe(200);
    expect(acceptDup.body.duplicate).toBe(true);

    // 5. Tracking & rule-based support
    const trackRes = await request(app)
      .get(`/api/orders/${fullFlowOrderId}/track`)
      .set('Authorization', `Bearer ${cust.token}`);
    expect(trackRes.status).toBe(200);
    expect(trackRes.body.order.id).toBe(fullFlowOrderId);
    expect(trackRes.body.assignment.rider_id).toBe(rider1.id);

    const supportRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ orderId: fullFlowOrderId, question: 'Has a rider been assigned?' });
    expect(supportRes.status).toBe(200);
    expect(supportRes.body.deterministic).toBe(true);
    expect(supportRes.body.intent).toBe('rider_assignment');
    expect(supportRes.body.answer).toContain(rider1.id);

    // 6. Pick up and deliver -> releases rider capacity back to 0
    expect(
      (
        await request(app)
          .post(`/api/orders/${fullFlowOrderId}/status`)
          .set('Authorization', `Bearer ${rider1.token}`)
          .send({ status: 'PICKED_UP' })
      ).status,
    ).toBe(200);

    const delivered = await request(app)
      .post(`/api/orders/${fullFlowOrderId}/status`)
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ status: 'DELIVERED' });
    expect(delivered.status).toBe(200);
    expect(delivered.body.order.status).toBe('DELIVERED');

    const dbRider1 = await prisma.rider.findUnique({ where: { id: rider1.id } });
    expect(dbRider1.activeLoad).toBe(0);
    expect(dbRider1.status).toBe('AVAILABLE');

    // Offer expiry logic smoke check
    const expiredSkip = await processOfferExpiryJob(
      { offerId: offerRes1.offerId, orderId: fullFlowOrderId },
      { enqueueDispatchOrderJob: async () => {} },
    );
    expect(expiredSkip.outcome).toBe('skipped');
  });

  test('Concurrency & capacity invariants: single active assignment and atomic 2-order batching', async () => {
    const cust = evalActors.customers[1];
    const rest = evalActors.restaurants[0];
    const riderA = evalActors.riders[0];
    const riderB = evalActors.riders[1];
    const riderC = evalActors.riders[2];

    const adminEmail = `admin-${runId}@jest.local`;
    createdUserEmails.push(adminEmail);
    await prisma.user.create({
      data: {
        email: adminEmail,
        passwordHash: await bcrypt.hash('AdminPass123!', 4),
        name: 'Jest Admin',
        role: 'ADMIN',
      },
    });
    adminToken = (
      await request(app).post('/api/auth/login').send({ email: adminEmail, password: 'AdminPass123!' })
    ).body.token;

    // Make 2 compatible READY paid orders
    const mkOrder = async (lat, lng) => {
      const r = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${cust.token}`)
        .send({ restaurantId: rest.id, items: [{ name: 'Wrap', quantity: 1, unitPrice: 100 }], deliveryLat: lat, deliveryLng: lng });
      createdOrderIds.push(r.body.order.id);
      await prisma.order.update({
        where: { id: r.body.order.id },
        data: { status: 'READY', paymentStatus: 'SUCCEEDED', readyAt: new Date() },
      });
      return r.body.order.id;
    };

    const bo1 = await mkOrder(28.62, 77.21);
    const bo2 = await mkOrder(28.623, 77.212);

    // Concurrent batch race: 2 riders try to claim the exact same pair
    const [bA, bB] = await Promise.all([
      request(app).post('/api/dispatch/batch').set('Authorization', `Bearer ${adminToken}`).send({ riderId: riderA.id, orderIds: [bo1, bo2] }),
      request(app).post('/api/dispatch/batch').set('Authorization', `Bearer ${adminToken}`).send({ riderId: riderB.id, orderIds: [bo1, bo2] }),
    ]);
    expect([bA.status, bB.status].sort()).toEqual([200, 409]);
    const winner = bA.status === 200 ? bA.body : bB.body;
    expect(winner.active_load).toBe(2);
    expect(winner.assignments).toHaveLength(2);
    expect(winner.assignments[0].batchId).toBe(winner.assignments[1].batchId);

    // Capacity=1 rider racing 2 offers simultaneously
    await prisma.rider.update({ where: { id: riderC.id }, data: { capacity: 1, activeLoad: 0, status: 'AVAILABLE' } });
    const co1 = await mkOrder(28.62, 77.21);
    const co2 = await mkOrder(28.621, 77.211);
    const future = new Date(Date.now() + 30_000);
    const off1 = await prisma.dispatchOffer.create({ data: { orderId: co1, riderId: riderC.id, status: 'PENDING', expiresAt: future } });
    const off2 = await prisma.dispatchOffer.create({ data: { orderId: co2, riderId: riderC.id, status: 'PENDING', expiresAt: future } });

    const [ca1, ca2] = await Promise.all([
      request(app).post(`/api/riders/${riderC.id}/offers/${off1.id}/accept`).set('Authorization', `Bearer ${riderC.token}`),
      request(app).post(`/api/riders/${riderC.id}/offers/${off2.id}/accept`).set('Authorization', `Bearer ${riderC.token}`),
    ]);
    expect([ca1.status, ca2.status].sort()).toEqual([200, 409]);
    expect((await prisma.rider.findUnique({ where: { id: riderC.id } })).activeLoad).toBe(1);
  });

  test('Surge-aware ranking and ETA calculation respect business rules', () => {
    expect(calculateSurgeMultiplier({ readyBacklog: 1, availableRiders: 4 }).surgeMultiplier).toBe(1);
    expect(calculateSurgeMultiplier({ readyBacklog: 50, availableRiders: 1 }).surgeMultiplier).toBe(2);

    const ranked = rankEligibleRidersWithSurge(
      [
        { riderId: 'busy', distanceMeters: 250, capacity: 2, activeLoad: 1, availableSlots: 1 },
        { riderId: 'free', distanceMeters: 260, capacity: 2, activeLoad: 0, availableSlots: 2 },
      ],
      2,
    );
    expect(ranked[0].riderId).toBe('free');

    expect(
      calculateOrderEta({
        orderStatus: 'PICKED_UP',
        restaurantLoc: { lat: 28.61, lng: 77.2 },
        deliveryLoc: { lat: 28.63, lng: 77.22 },
        riderLoc: null,
      }),
    ).toBeNull();
  });

  test('Rate limiting enforces HTTP 429 and skips evaluation endpoints by default', async () => {
    const counts = new Map();
    setRateLimitStore({
      isReady: () => true,
      async increment(key) {
        const n = (counts.get(key) || 0) + 1;
        counts.set(key, n);
        return { count: n, resetAt: Date.now() + 60_000 };
      },
    });
    const customerRow = await prisma.customer.findUnique({
      where: { id: evalActors.customers[0].id },
      select: { userId: true },
    });
    counts.set(`orders:create:user:${customerRow.userId}`, 9999);
    counts.set('orders:create:ip:::ffff:127.0.0.1', 9999);
    counts.set('orders:create:ip:127.0.0.1', 9999);

    const blocked = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${evalActors.customers[0].token}`)
      .send({});
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMIT_EXCEEDED');

    const evalOk = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 0, restaurants: 0, customers: 0, near: { lat: 28.61, lng: 77.2 } });
    expect(evalOk.status).toBe(201);

    setRateLimitStore(null);
  });

  const liveRedisTest = process.env.RUN_LIVE_REDIS_TESTS === 'true' ? test : test.skip;
  liveRedisTest('Live Redis GEO round-trip (requires running Docker tomato-redis)', async () => {
    expect(redisAvailable).toBe(true);
    const rider = evalActors.riders[0];
    const locRes = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 28.6139, lng: 77.209 });
    expect(locRes.status).toBe(200);
    expect(locRes.body.online).toBe(true);
  });
});
