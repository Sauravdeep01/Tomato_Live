import { performance } from 'node:perf_hooks';
import { haversineDistanceMeters } from '../src/utils/geo.js';
import { calculateSurgeMultiplier, rankEligibleRidersWithSurge } from '../src/modules/dispatch/surge.service.js';
import { areOrdersBatchCompatible, planBatchRoute } from '../src/modules/dispatch/batching.service.js';
import { calculateOrderEta } from '../src/modules/tracking/eta.service.js';

const ORDER_COUNT = Number(process.env.SIM_ORDERS || 200);
const RIDER_COUNT = Number(process.env.SIM_RIDERS || 100);
const ANCHOR = { lat: 28.6139, lng: 77.209 };

function randomNearby(spread = 0.04) {
  return {
    lat: Number((ANCHOR.lat + (Math.random() - 0.5) * spread).toFixed(6)),
    lng: Number((ANCHOR.lng + (Math.random() - 0.5) * spread).toFixed(6)),
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(3));
}

const riders = Array.from({ length: RIDER_COUNT }, (_, i) => ({
  riderId: `rider-${i + 1}`,
  ...randomNearby(0.05),
  capacity: 2,
  activeLoad: 0,
  availableSlots: 2,
}));

const orders = Array.from({ length: ORDER_COUNT }, (_, i) => ({
  id: `order-${i + 1}`,
  restaurantId: `rest-${(i % 10) + 1}`,
  pickup: randomNearby(0.02),
  drop: randomNearby(0.05),
  status: 'READY',
}));

const startTotal = performance.now();
const dispatchLatenciesMs = [];
let assignedCount = 0;
let unassignedCount = 0;
let batchesFormed = 0;

for (let i = 0; i < orders.length; i++) {
  const order = orders[i];
  const t0 = performance.now();

  const eligible = riders
    .filter((r) => r.activeLoad < r.capacity)
    .map((r) => ({
      ...r,
      distanceMeters: haversineDistanceMeters({ lat: r.lat, lng: r.lng }, order.pickup),
    }))
    .filter((r) => r.distanceMeters <= 5000);

  const backlog = orders.length - assignedCount;
  const { surgeMultiplier } = calculateSurgeMultiplier({
    readyBacklog: backlog,
    availableRiders: eligible.length,
  });

  const ranked = rankEligibleRidersWithSurge(eligible, surgeMultiplier);
  if (ranked.length > 0) {
    const target = riders.find((r) => r.riderId === ranked[0].riderId);
    target.activeLoad += 1;
    target.availableSlots = target.capacity - target.activeLoad;
    assignedCount += 1;
  } else {
    unassignedCount += 1;
  }

  dispatchLatenciesMs.push(performance.now() - t0);
}

// Simulate batch compatibility scan across adjacent orders
for (let i = 0; i < orders.length - 1; i += 2) {
  const a = orders[i];
  const b = orders[i + 1];
  if (areOrdersBatchCompatible(a, b).compatible) {
    planBatchRoute({ riderLoc: ANCHOR, orders: [a, b] });
    batchesFormed += 1;
  }
}

// Simulate 100 moving riders updating position + ETA calculation
const etaLatenciesMs = [];
for (const rider of riders) {
  const t0 = performance.now();
  rider.lat += (Math.random() - 0.5) * 0.001;
  rider.lng += (Math.random() - 0.5) * 0.001;
  calculateOrderEta({
    orderStatus: 'PICKED_UP',
    restaurantLoc: ANCHOR,
    deliveryLoc: orders[0].drop,
    riderLoc: { lat: rider.lat, lng: rider.lng },
  });
  etaLatenciesMs.push(performance.now() - t0);
}

dispatchLatenciesMs.sort((a, b) => a - b);
etaLatenciesMs.sort((a, b) => a - b);

const maxLoadObserved = Math.max(...riders.map((r) => r.activeLoad));
const totalMs = Number((performance.now() - startTotal).toFixed(2));

console.log(
  JSON.stringify(
    {
      simulation: 'tomato-live-local',
      orders: ORDER_COUNT,
      riders: RIDER_COUNT,
      assigned: assignedCount,
      unassigned: unassignedCount,
      maxRiderLoad: maxLoadObserved,
      capacityViolations: riders.filter((r) => r.activeLoad > r.capacity).length,
      compatibleBatchesFound: batchesFormed,
      dispatchLatencyMs: {
        p50: percentile(dispatchLatenciesMs, 50),
        p95: percentile(dispatchLatenciesMs, 95),
        max: percentile(dispatchLatenciesMs, 100),
      },
      etaUpdateLatencyMs: {
        p50: percentile(etaLatenciesMs, 50),
        p95: percentile(etaLatenciesMs, 95),
      },
      totalDurationMs: totalMs,
    },
    null,
    2,
  ),
);
