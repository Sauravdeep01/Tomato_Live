import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/AppError.js';
import { getRiderLocation as getLiveRiderLocation, isLocationFresh } from '../riders/rider.service.js';
import { calculateOrderEta } from '../tracking/eta.service.js';
import { canUserAccessOrder } from '../tracking/tracking.service.js';

export function classifySupportIntent(question) {
  const q = question.trim().toLowerCase();

  if (/\b(late|delay|delayed|taking so long|slow|overdue|why.*(wait|long|late|still))\b/.test(q)) {
    return 'delay';
  }
  if (/\b(eta|estimated|arrival|arrive|when will|how long|delivery time|time left)\b/.test(q)) {
    return 'eta';
  }
  if (/\b(where|location|live|track|map|far|close|near)\b/.test(q)) {
    return 'location';
  }
  if (/\b(rider|driver|delivery partner|assigned|picked up by|who is delivering)\b/.test(q)) {
    return 'rider_assignment';
  }
  if (/\b(status|state|stage|update|happening|progress)\b/.test(q)) {
    return 'status';
  }

  return 'fallback';
}

export async function getOrderStatus(orderId, deps = {}) {
  const db = deps.prisma ?? prisma;
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      customerId: true,
      restaurantId: true,
      status: true,
      paymentStatus: true,
      total: true,
      currency: true,
      estimatedPrepMinutes: true,
      estimatedDeliveryAt: true,
      deliveryLat: true,
      deliveryLng: true,
      readyAt: true,
      pickedUpAt: true,
      deliveredAt: true,
      cancelledAt: true,
      cancellationReason: true,
      dispatchAttempts: true,
      createdAt: true,
      updatedAt: true,
      restaurant: { select: { id: true, name: true, lat: true, lng: true } },
      assignments: {
        orderBy: { assignedAt: 'desc' },
        select: { id: true, riderId: true, batchId: true, status: true, assignedAt: true },
      },
    },
  });

  if (!order) {
    throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  }

  return order;
}

export async function getRiderLocation(orderId, deps = {}) {
  const db = deps.prisma ?? prisma;
  const fetchRedisLoc = deps.getLiveRiderLocation ?? getLiveRiderLocation;
  const nowMs = deps.now ? deps.now().getTime() : Date.now();

  const activeAssignment = await db.orderAssignment.findFirst({
    where: { orderId, status: { in: ['ASSIGNED', 'PICKED_UP'] } },
    select: {
      riderId: true,
      status: true,
      rider: {
        select: { lastLat: true, lastLng: true, lastLocationAt: true },
      },
    },
  });

  if (!activeAssignment) {
    return { available: false, reason: 'unassigned', riderId: null, location: null };
  }

  try {
    const live = await fetchRedisLoc(activeAssignment.riderId, nowMs);
    if (live.online) {
      return {
        available: true,
        reason: 'online',
        riderId: activeAssignment.riderId,
        location: {
          lat: live.lat,
          lng: live.lng,
          updated_at: live.updatedAt,
          source: 'redis',
        },
      };
    }
    return {
      available: false,
      reason: 'stale',
      riderId: activeAssignment.riderId,
      location: null,
      last_updated_at: live.updatedAt,
    };
  } catch {
    const dbLoc = activeAssignment.rider;
    if (
      dbLoc?.lastLocationAt &&
      dbLoc.lastLat !== null &&
      dbLoc.lastLng !== null &&
      isLocationFresh(dbLoc.lastLocationAt.getTime(), nowMs)
    ) {
      return {
        available: true,
        reason: 'online',
        riderId: activeAssignment.riderId,
        location: {
          lat: dbLoc.lastLat,
          lng: dbLoc.lastLng,
          updated_at: dbLoc.lastLocationAt.toISOString(),
          source: 'postgres_fallback',
        },
      };
    }
    return {
      available: false,
      reason: 'unavailable',
      riderId: activeAssignment.riderId,
      location: null,
    };
  }
}

export async function getOrderTimeline(orderId, deps = {}) {
  const db = deps.prisma ?? prisma;
  const rows = await db.orderStatusHistory.findMany({
    where: { orderId },
    orderBy: { createdAt: 'asc' },
    select: {
      fromStatus: true,
      toStatus: true,
      changedByRole: true,
      reason: true,
      createdAt: true,
    },
  });

  return rows.map((row) => ({
    from_status: row.fromStatus,
    to_status: row.toStatus,
    changed_by_role: row.changedByRole ? row.changedByRole.toLowerCase() : null,
    reason: row.reason,
    created_at: row.createdAt,
  }));
}

export async function getDispatchHistory(orderId, deps = {}) {
  const db = deps.prisma ?? prisma;
  const [offers, assignments] = await Promise.all([
    db.dispatchOffer.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        riderId: true,
        status: true,
        distanceMeters: true,
        attemptNumber: true,
        expiresAt: true,
        respondedAt: true,
        createdAt: true,
      },
    }),
    db.orderAssignment.findMany({
      where: { orderId },
      orderBy: { assignedAt: 'asc' },
      select: {
        id: true,
        riderId: true,
        batchId: true,
        status: true,
        assignedAt: true,
        pickedUpAt: true,
        deliveredAt: true,
        cancelledAt: true,
      },
    }),
  ]);

  return {
    total_offers: offers.length,
    expired_offers: offers.filter((o) => o.status === 'EXPIRED').length,
    rejected_offers: offers.filter((o) => o.status === 'REJECTED').length,
    pending_offers: offers.filter((o) => o.status === 'PENDING').length,
    offers,
    assignments,
  };
}

export async function getOrderETA(orderId, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  const order = deps.order ?? (await getOrderStatus(orderId, deps));
  const riderLoc = deps.riderLoc ?? (await getRiderLocation(orderId, deps));

  return calculateOrderEta({
    orderStatus: order.status,
    restaurantLoc: { lat: order.restaurant.lat, lng: order.restaurant.lng },
    deliveryLoc: { lat: order.deliveryLat, lng: order.deliveryLng },
    riderLoc: riderLoc.available ? { lat: riderLoc.location.lat, lng: riderLoc.location.lng } : null,
    estimatedPrepMinutes: order.estimatedPrepMinutes,
    createdAt: order.createdAt,
    deliveredAt: order.deliveredAt,
    now,
  });
}

export function classifyDelayReason({ order, timeline, dispatchHistory, riderLoc, now = new Date() }) {
  if (order.status === 'CANCELLED') {
    return {
      code: 'ORDER_CANCELLED',
      message: order.cancellationReason
        ? `Your order was cancelled: ${order.cancellationReason}.`
        : 'Your order was cancelled.',
    };
  }

  if (order.status === 'DELIVERED') {
    return {
      code: 'ORDER_DELIVERED',
      message: order.deliveredAt
        ? `Your order has already been delivered at ${new Date(order.deliveredAt).toISOString()}.`
        : 'Your order has already been delivered.',
    };
  }

  if (order.paymentStatus !== 'SUCCEEDED' && order.status === 'PLACED') {
    return {
      code: 'PAYMENT_PENDING',
      message: 'Payment is still pending. The restaurant cannot accept your order until payment succeeds.',
    };
  }

  if (order.status === 'ACCEPTED') {
    const acceptedEvent = [...timeline].reverse().find((e) => e.to_status === 'ACCEPTED');
    const startedAt = acceptedEvent ? new Date(acceptedEvent.created_at) : new Date(order.createdAt);
    const elapsedMinutes = Math.floor((now.getTime() - startedAt.getTime()) / 60_000);
    const expectedPrep = order.estimatedPrepMinutes ?? 15;

    if (elapsedMinutes > expectedPrep) {
      return {
        code: 'RESTAURANT_PREPARATION_DELAY',
        message: `The restaurant is taking longer than expected (${elapsedMinutes} min elapsed vs ${expectedPrep} min estimated prep time).`,
      };
    }

    return {
      code: 'NO_DELAY_DETECTED',
      message: `Your order is being prepared by ${order.restaurant.name} (${elapsedMinutes} of ${expectedPrep} min estimated prep time).`,
    };
  }

  const activeAssignment = order.assignments.find(
    (a) => a.status === 'ASSIGNED' || a.status === 'PICKED_UP',
  );

  if (order.status === 'READY' && !activeAssignment) {
    if (dispatchHistory.expired_offers > 0) {
      return {
        code: 'RIDER_OFFER_EXPIRED',
        message: `Your order is ready, and ${dispatchHistory.expired_offers} rider offer(s) expired. The system is offering it to another nearby rider.`,
      };
    }

    return {
      code: 'NO_AVAILABLE_RIDER',
      message: 'Your order is ready, and no eligible rider has accepted it yet.',
    };
  }

  if (activeAssignment && !riderLoc.available) {
    return {
      code: 'RIDER_LOCATION_STALE',
      message:
        riderLoc.reason === 'stale'
          ? 'A rider is assigned, but their location has not updated in over 60 seconds.'
          : 'A rider is assigned, but live rider location is currently unavailable.',
    };
  }

  if (
    order.status === 'PICKED_UP' &&
    order.estimatedDeliveryAt &&
    now.getTime() > new Date(order.estimatedDeliveryAt).getTime()
  ) {
    const overdueMinutes = Math.max(
      1,
      Math.ceil((now.getTime() - new Date(order.estimatedDeliveryAt).getTime()) / 60_000),
    );
    return {
      code: 'DELIVERY_TAKING_LONGER_THAN_ESTIMATED',
      message: `Your order is picked up and taking about ${overdueMinutes} minute(s) longer than previously estimated.`,
    };
  }

  return {
    code: 'NO_DELAY_DETECTED',
    message: `No delay is currently detected. Order status is ${order.status}.`,
  };
}

export async function answerSupportQuestion({ orderId, question, user }, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  const order = await getOrderStatus(orderId, deps);

  if (!canUserAccessOrder({ order, user })) {
    throw new AppError('You are not authorized to access support for this order', 403, 'FORBIDDEN');
  }

  const intent = classifySupportIntent(question);
  const [timeline, dispatchHistory, riderLoc] = await Promise.all([
    getOrderTimeline(orderId, deps),
    getDispatchHistory(orderId, deps),
    getRiderLocation(orderId, { ...deps, now: () => now }),
  ]);
  const eta = await getOrderETA(orderId, { ...deps, order, riderLoc, now: () => now });
  const activeAssignment =
    order.assignments.find((a) => a.status === 'ASSIGNED' || a.status === 'PICKED_UP') ?? null;

  let answer;
  let delayReason = null;

  switch (intent) {
    case 'status': {
      answer = `Your order status is ${order.status} (payment status: ${order.paymentStatus}).`;
      break;
    }
    case 'rider_assignment': {
      if (activeAssignment) {
        answer = `Yes, a rider (${activeAssignment.riderId}) is assigned with assignment status ${activeAssignment.status}.`;
      } else if (order.status === 'DELIVERED') {
        answer = 'Your order has already been delivered.';
      } else if (order.status === 'CANCELLED') {
        answer = 'Your order was cancelled, so no rider is assigned.';
      } else if (dispatchHistory.pending_offers > 0) {
        answer = 'No rider has accepted yet. An offer is currently pending with a nearby rider.';
      } else {
        answer = 'No rider has been assigned yet.';
      }
      break;
    }
    case 'location': {
      if (order.status === 'DELIVERED') {
        answer = 'Your order has already been delivered.';
      } else if (order.status === 'CANCELLED') {
        answer = 'Your order was cancelled, so live tracking is no longer active.';
      } else if (!activeAssignment) {
        answer = `No rider is assigned yet. Current order status is ${order.status} at ${order.restaurant.name}.`;
      } else if (riderLoc.available) {
        answer = `Your rider's latest location is (${riderLoc.location.lat}, ${riderLoc.location.lng}), updated at ${riderLoc.location.updated_at}.`;
      } else if (riderLoc.reason === 'stale') {
        answer = 'A rider is assigned, but their latest location is stale (no update in the last 60 seconds), so I cannot report a current live position.';
      } else {
        answer = 'A rider is assigned, but live location data is currently unavailable.';
      }
      break;
    }
    case 'eta': {
      if (order.status === 'DELIVERED') {
        answer = 'Your order has already been delivered.';
      } else if (order.status === 'CANCELLED') {
        answer = 'Your order was cancelled, so there is no estimated delivery time.';
      } else if (eta) {
        answer = `Estimated delivery time is approximately ${eta.minutes} minute(s) (around ${eta.estimated_delivery_at}), based on ${eta.basis.replaceAll('_', ' ')}.`;
      } else {
        answer = 'An estimated delivery time is currently unavailable because live rider location data is missing.';
      }
      break;
    }
    case 'delay': {
      delayReason = classifyDelayReason({ order, timeline, dispatchHistory, riderLoc, now });
      answer = delayReason.message;
      break;
    }
    default: {
      answer = `I can help with order status, rider assignment, live location, ETA, and delay reasons. Currently, your order status is ${order.status} (payment: ${order.paymentStatus}).`;
      break;
    }
  }

  return {
    order_id: order.id,
    intent,
    answer,
    delay_reason: delayReason,
    data: {
      status: order.status,
      payment_status: order.paymentStatus,
      assignment: activeAssignment,
      rider_location: riderLoc.available ? riderLoc.location : null,
      location_status: riderLoc.reason,
      eta,
      dispatch_summary: {
        total_offers: dispatchHistory.total_offers,
        expired_offers: dispatchHistory.expired_offers,
        rejected_offers: dispatchHistory.rejected_offers,
        pending_offers: dispatchHistory.pending_offers,
      },
      timeline,
    },
    deterministic: true,
  };
}
