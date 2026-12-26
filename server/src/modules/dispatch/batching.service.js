import crypto from 'node:crypto';
import { prisma } from '../../config/prisma.js';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';
import { estimateTravelMinutes, haversineDistanceKm } from '../../utils/geo.js';
import { emitOrderStatusUpdate } from '../../sockets/tracking.socket.js';

export const MAX_BATCH_SIZE = 2;

export function areOrdersBatchCompatible(
  orderA,
  orderB,
  {
    maxPickupDistanceKm = env.batchMaxPickupDistanceKm,
    maxDropDistanceKm = env.batchMaxDropDistanceKm,
  } = {},
) {
  const sameRestaurant = orderA.restaurantId === orderB.restaurantId;
  const pickupDistanceKm = sameRestaurant
    ? 0
    : haversineDistanceKm(orderA.pickup, orderB.pickup);
  const dropDistanceKm = haversineDistanceKm(orderA.drop, orderB.drop);

  const compatible = pickupDistanceKm <= maxPickupDistanceKm && dropDistanceKm <= maxDropDistanceKm;

  return {
    compatible,
    pickupDistanceKm: Number(pickupDistanceKm.toFixed(3)),
    dropDistanceKm: Number(dropDistanceKm.toFixed(3)),
  };
}

export function planBatchRoute({ riderLoc, orders, speedKmh = env.etaAvgSpeedKmh, now = new Date() }) {
  const [firstOrder, secondOrder] = orders;
  const start = riderLoc ?? firstOrder.pickup;

  const distToA = haversineDistanceKm(start, firstOrder.pickup);
  const distToB = haversineDistanceKm(start, secondOrder.pickup);
  const pickupSequence = distToA <= distToB ? [firstOrder, secondOrder] : [secondOrder, firstOrder];

  const stops = [];
  let cursor = start;
  let totalKm = 0;

  const distinctPickups = firstOrder.restaurantId !== secondOrder.restaurantId;
  if (distinctPickups) {
    for (const order of pickupSequence) {
      const legKm = haversineDistanceKm(cursor, order.pickup);
      totalKm += legKm;
      stops.push({
        type: 'pickup',
        orderId: order.id,
        lat: order.pickup.lat,
        lng: order.pickup.lng,
        legDistanceKm: Number(legKm.toFixed(3)),
        etaMinutes: estimateTravelMinutes(totalKm, speedKmh),
      });
      cursor = order.pickup;
    }
  } else {
    const legKm = haversineDistanceKm(cursor, firstOrder.pickup);
    totalKm += legKm;
    stops.push({
      type: 'pickup',
      orderId: pickupSequence.map((o) => o.id).join(','),
      lat: firstOrder.pickup.lat,
      lng: firstOrder.pickup.lng,
      legDistanceKm: Number(legKm.toFixed(3)),
      etaMinutes: estimateTravelMinutes(totalKm, speedKmh),
    });
    cursor = firstOrder.pickup;
  }

  const dropToA = haversineDistanceKm(cursor, firstOrder.drop);
  const dropToB = haversineDistanceKm(cursor, secondOrder.drop);
  const dropSequence = dropToA <= dropToB ? [firstOrder, secondOrder] : [secondOrder, firstOrder];

  const orderEtas = {};
  for (const order of dropSequence) {
    const legKm = haversineDistanceKm(cursor, order.drop);
    totalKm += legKm;
    const etaMinutes = estimateTravelMinutes(totalKm, speedKmh);
    const estimatedDeliveryAt = new Date(now.getTime() + etaMinutes * 60_000);
    stops.push({
      type: 'drop',
      orderId: order.id,
      lat: order.drop.lat,
      lng: order.drop.lng,
      legDistanceKm: Number(legKm.toFixed(3)),
      etaMinutes,
      estimatedDeliveryAt: estimatedDeliveryAt.toISOString(),
    });
    orderEtas[order.id] = { etaMinutes, estimatedDeliveryAt };
    cursor = order.drop;
  }

  return {
    totalDistanceKm: Number(totalKm.toFixed(3)),
    totalEtaMinutes: estimateTravelMinutes(totalKm, speedKmh),
    stops,
    orderEtas,
  };
}

export async function assignBatchAtomically(
  { riderId, orderIds, speedKmh = env.etaAvgSpeedKmh },
  deps = {},
) {
  const db = deps.prisma ?? prisma;
  const now = deps.now ? deps.now() : new Date();

  const uniqueOrderIds = Array.from(new Set(orderIds || []));
  if (uniqueOrderIds.length !== MAX_BATCH_SIZE) {
    throw new AppError(
      `A batch must contain exactly ${MAX_BATCH_SIZE} distinct orders`,
      400,
      'INVALID_BATCH',
    );
  }

  const sortedOrderIds = [...uniqueOrderIds].sort();

  try {
    const result = await db.$transaction(async (tx) => {
      const [rider] = await tx.$queryRaw`
        SELECT r."id", r."capacity", r."active_load" AS "activeLoad", r."status",
               r."last_lat" AS "lastLat", r."last_lng" AS "lastLng", u."is_active" AS "isActive"
        FROM "riders" r
        JOIN "users" u ON u."id" = r."user_id"
        WHERE r."id" = ${riderId}::uuid
        FOR UPDATE OF r
      `;

      if (!rider) {
        throw new AppError('Rider not found', 404, 'RIDER_NOT_FOUND');
      }

      if (!rider.isActive || rider.status === 'OFFLINE') {
        throw new AppError('Rider is not eligible for batch assignment', 409, 'RIDER_NOT_ELIGIBLE');
      }

      if (rider.capacity - rider.activeLoad < MAX_BATCH_SIZE) {
        throw new AppError(
          'Rider does not have enough capacity for a 2-order batch',
          409,
          'RIDER_CAPACITY_EXCEEDED',
        );
      }

      const [orderAId, orderBId] = sortedOrderIds;
      const lockedOrders = await tx.$queryRaw`
        SELECT o."id", o."restaurant_id" AS "restaurantId", o."status", o."payment_status" AS "paymentStatus",
               o."delivery_lat" AS "deliveryLat", o."delivery_lng" AS "deliveryLng",
               res."lat" AS "pickupLat", res."lng" AS "pickupLng"
        FROM "orders" o
        JOIN "restaurants" res ON res."id" = o."restaurant_id"
        WHERE o."id" IN (${orderAId}::uuid, ${orderBId}::uuid)
        ORDER BY o."id" ASC
        FOR UPDATE OF o
      `;

      if (lockedOrders.length !== MAX_BATCH_SIZE) {
        throw new AppError('One or more orders in batch were not found', 404, 'ORDER_NOT_FOUND');
      }

      for (const order of lockedOrders) {
        if (order.status !== 'READY') {
          throw new AppError(`Order ${order.id} is not READY`, 409, 'ORDER_NOT_READY');
        }
        if (order.paymentStatus !== 'SUCCEEDED') {
          throw new AppError(`Order ${order.id} is not paid`, 409, 'PAYMENT_REQUIRED');
        }
      }

      const existingAssignments = await tx.orderAssignment.findMany({
        where: {
          orderId: { in: sortedOrderIds },
          status: { in: ['ASSIGNED', 'PICKED_UP'] },
        },
        select: { orderId: true },
      });

      if (existingAssignments.length > 0) {
        throw new AppError(
          'One or more orders are already assigned',
          409,
          'ORDER_ALREADY_ASSIGNED',
        );
      }

      const routeOrders = lockedOrders.map((o) => ({
        id: o.id,
        restaurantId: o.restaurantId,
        pickup: { lat: o.pickupLat, lng: o.pickupLng },
        drop: { lat: o.deliveryLat, lng: o.deliveryLng },
      }));

      const compatibility = areOrdersBatchCompatible(routeOrders[0], routeOrders[1], {
        maxPickupDistanceKm: deps.maxPickupDistanceKm ?? env.batchMaxPickupDistanceKm,
        maxDropDistanceKm: deps.maxDropDistanceKm ?? env.batchMaxDropDistanceKm,
      });

      if (!compatibility.compatible) {
        throw new AppError(
          'Orders are not geographically compatible for batching',
          409,
          'BATCH_INCOMPATIBLE',
          compatibility,
        );
      }

      const riderLoc =
        rider.lastLat !== null && rider.lastLng !== null
          ? { lat: rider.lastLat, lng: rider.lastLng }
          : null;

      const route = planBatchRoute({ riderLoc, orders: routeOrders, speedKmh, now });
      const batchId = crypto.randomUUID();
      const newLoad = rider.activeLoad + MAX_BATCH_SIZE;

      const riderUpdate = await tx.rider.updateMany({
        where: {
          id: riderId,
          activeLoad: { lte: rider.capacity - MAX_BATCH_SIZE },
        },
        data: {
          activeLoad: { increment: MAX_BATCH_SIZE },
          status: newLoad >= rider.capacity ? 'BUSY' : 'AVAILABLE',
        },
      });

      if (riderUpdate.count !== 1) {
        throw new AppError(
          'Rider does not have enough capacity for a 2-order batch',
          409,
          'RIDER_CAPACITY_EXCEEDED',
        );
      }

      await tx.dispatchOffer.updateMany({
        where: { orderId: { in: sortedOrderIds }, status: 'PENDING' },
        data: { status: 'CANCELLED', respondedAt: now },
      });

      const assignments = [];
      for (const orderId of sortedOrderIds) {
        const assignment = await tx.orderAssignment.create({
          data: {
            orderId,
            riderId,
            batchId,
            status: 'ASSIGNED',
            assignedAt: now,
          },
          select: {
            id: true,
            orderId: true,
            riderId: true,
            batchId: true,
            status: true,
            assignedAt: true,
          },
        });

        await tx.order.update({
          where: { id: orderId },
          data: { estimatedDeliveryAt: route.orderEtas[orderId].estimatedDeliveryAt },
        });

        assignments.push(assignment);
      }

      return {
        batch_id: batchId,
        rider_id: riderId,
        active_load: newLoad,
        capacity: rider.capacity,
        compatibility,
        route: {
          total_distance_km: route.totalDistanceKm,
          total_eta_minutes: route.totalEtaMinutes,
          stops: route.stops,
        },
        assignments,
      };
    });

    logger.info('dispatch_batch_assigned', {
      batchId: result.batch_id,
      riderId: result.rider_id,
      orderIds: sortedOrderIds,
    });

    for (const assignment of result.assignments) {
      emitOrderStatusUpdate(assignment.orderId, {
        status: 'READY',
        assignment: {
          id: assignment.id,
          rider_id: assignment.riderId,
          batch_id: assignment.batchId,
          status: assignment.status,
          assigned_at: assignment.assignedAt,
        },
        updated_at: new Date().toISOString(),
      });
    }

    return result;
  } catch (error) {
    if (error?.code === 'P2002') {
      throw new AppError(
        'One or more orders are already assigned',
        409,
        'ORDER_ALREADY_ASSIGNED',
      );
    }
    throw error;
  }
}
