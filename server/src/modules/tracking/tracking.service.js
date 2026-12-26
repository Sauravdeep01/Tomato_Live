import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/AppError.js';
import { getRiderLocation, isLocationFresh } from '../riders/rider.service.js';
import { calculateOrderEta } from './eta.service.js';

export function canUserAccessOrder({ order, user }) {
  if (!user || !order) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'customer' && order.customerId === user.customerId) return true;
  if (user.role === 'restaurant' && order.restaurantId === user.restaurantId) return true;
  if (
    user.role === 'rider' &&
    Boolean(user.riderId) &&
    (order.assignments ?? []).some((a) => a.riderId === user.riderId)
  ) {
    return true;
  }
  return false;
}

const TRACKING_ORDER_SELECT = {
  id: true,
  customerId: true,
  restaurantId: true,
  status: true,
  paymentStatus: true,
  total: true,
  currency: true,
  deliveryAddress: true,
  deliveryLat: true,
  deliveryLng: true,
  estimatedPrepMinutes: true,
  estimatedDeliveryAt: true,
  readyAt: true,
  pickedUpAt: true,
  deliveredAt: true,
  cancelledAt: true,
  cancellationReason: true,
  createdAt: true,
  updatedAt: true,
  restaurant: {
    select: { id: true, name: true, lat: true, lng: true },
  },
  assignments: {
    orderBy: { assignedAt: 'desc' },
    select: {
      id: true,
      riderId: true,
      batchId: true,
      status: true,
      assignedAt: true,
      pickedUpAt: true,
      deliveredAt: true,
      rider: {
        select: {
          lastLat: true,
          lastLng: true,
          lastLocationAt: true,
        },
      },
    },
  },
  statusHistory: {
    orderBy: { createdAt: 'asc' },
    select: {
      fromStatus: true,
      toStatus: true,
      changedByRole: true,
      reason: true,
      createdAt: true,
    },
  },
};

async function resolveFreshRiderLocation(assignment, nowMs) {
  if (!assignment) {
    return { location: null, status: 'unassigned' };
  }

  try {
    const redisLoc = await getRiderLocation(assignment.riderId, nowMs);
    if (redisLoc.online) {
      return {
        location: {
          lat: redisLoc.lat,
          lng: redisLoc.lng,
          updated_at: redisLoc.updatedAt,
          online: true,
          source: 'redis',
        },
        status: 'online',
      };
    }
    return { location: null, status: 'offline_or_stale' };
  } catch {
    const dbLoc = assignment.rider;
    if (
      dbLoc?.lastLocationAt &&
      dbLoc.lastLat !== null &&
      dbLoc.lastLng !== null &&
      isLocationFresh(dbLoc.lastLocationAt.getTime(), nowMs)
    ) {
      return {
        location: {
          lat: dbLoc.lastLat,
          lng: dbLoc.lastLng,
          updated_at: dbLoc.lastLocationAt.toISOString(),
          online: true,
          source: 'postgres_fallback',
        },
        status: 'online',
      };
    }
    return { location: null, status: 'unavailable' };
  }
}

export async function getOrderTrackingSnapshot({ orderId, user, now = new Date() }, deps = {}) {
  const db = deps.prisma ?? prisma;
  const resolveLoc = deps.resolveFreshRiderLocation ?? resolveFreshRiderLocation;

  const order = await db.order.findUnique({
    where: { id: orderId },
    select: TRACKING_ORDER_SELECT,
  });

  if (!order) {
    throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  }

  if (!canUserAccessOrder({ order, user })) {
    throw new AppError('You are not authorized to track this order', 403, 'FORBIDDEN');
  }

  const activeAssignment =
    order.assignments.find((a) => a.status === 'ASSIGNED' || a.status === 'PICKED_UP') ??
    order.assignments[0] ??
    null;

  const isActiveAssignment =
    activeAssignment &&
    (activeAssignment.status === 'ASSIGNED' || activeAssignment.status === 'PICKED_UP');

  const { location: riderLocation, status: locationStatus } = isActiveAssignment
    ? await resolveLoc(activeAssignment, now.getTime())
    : { location: null, status: activeAssignment ? 'completed' : 'unassigned' };

  const eta = calculateOrderEta({
    orderStatus: order.status,
    restaurantLoc: { lat: order.restaurant.lat, lng: order.restaurant.lng },
    deliveryLoc: { lat: order.deliveryLat, lng: order.deliveryLng },
    riderLoc: riderLocation ? { lat: riderLocation.lat, lng: riderLocation.lng } : null,
    estimatedPrepMinutes: order.estimatedPrepMinutes,
    createdAt: order.createdAt,
    deliveredAt: order.deliveredAt,
    now,
  });

  return {
    order: {
      id: order.id,
      status: order.status,
      payment_status: order.paymentStatus,
      total: Number(Number(order.total).toFixed(2)),
      currency: order.currency,
      restaurant: order.restaurant,
      delivery: {
        address: order.deliveryAddress,
        lat: order.deliveryLat,
        lng: order.deliveryLng,
      },
      ready_at: order.readyAt,
      picked_up_at: order.pickedUpAt,
      delivered_at: order.deliveredAt,
      cancelled_at: order.cancelledAt,
      cancellation_reason: order.cancellationReason,
      updated_at: order.updatedAt,
    },
    assignment: activeAssignment
      ? {
          id: activeAssignment.id,
          rider_id: activeAssignment.riderId,
          batch_id: activeAssignment.batchId,
          status: activeAssignment.status,
          assigned_at: activeAssignment.assignedAt,
        }
      : null,
    rider_location: riderLocation,
    location_status: locationStatus,
    eta,
    status_history: order.statusHistory.map((h) => ({
      from_status: h.fromStatus,
      to_status: h.toStatus,
      changed_by_role: h.changedByRole ? h.changedByRole.toLowerCase() : null,
      reason: h.reason,
      created_at: h.createdAt,
    })),
  };
}
