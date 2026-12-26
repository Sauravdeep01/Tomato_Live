import crypto from 'node:crypto';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/AppError.js';
import { emitOrderStatusUpdate } from '../../sockets/tracking.socket.js';
import { assertCanTransitionOrder, assertValidTransition } from './order.stateMachine.js';

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const ORDERS_CREATE_PATH = '/api/orders';

const ORDER_SELECT = {
  id: true,
  customerId: true,
  restaurantId: true,
  status: true,
  paymentStatus: true,
  items: true,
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
  statusHistory: {
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      fromStatus: true,
      toStatus: true,
      changedByRole: true,
      reason: true,
      createdAt: true,
    },
  },
};

function toOrderResponse(order) {
  return {
    id: order.id,
    status: order.status,
    total: Number(Number(order.total).toFixed(2)),
    currency: order.currency,
    paymentStatus: order.paymentStatus,
    customerId: order.customerId,
    restaurantId: order.restaurantId,
    items: order.items,
    deliveryAddress: order.deliveryAddress,
    deliveryLat: order.deliveryLat,
    deliveryLng: order.deliveryLng,
    estimatedPrepMinutes: order.estimatedPrepMinutes,
    estimatedDeliveryAt: order.estimatedDeliveryAt,
    readyAt: order.readyAt,
    pickedUpAt: order.pickedUpAt,
    deliveredAt: order.deliveredAt,
    cancelledAt: order.cancelledAt,
    cancellationReason: order.cancellationReason,
    statusHistory: (order.statusHistory ?? []).map((entry) => ({
      id: entry.id,
      fromStatus: entry.fromStatus,
      toStatus: entry.toStatus,
      changedByRole: entry.changedByRole ? entry.changedByRole.toLowerCase() : null,
      reason: entry.reason,
      createdAt: entry.createdAt,
    })),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

function normalizeItemsAndTotal(items) {
  let totalMinor = 0;

  const normalizedItems = items.map((item) => {
    const unitMinor = Math.round(item.unitPrice * 100);
    if (!Number.isSafeInteger(unitMinor) || unitMinor <= 0) {
      throw new AppError('Invalid item unitPrice', 400, 'VALIDATION_ERROR');
    }
    if (Math.abs(item.unitPrice * 100 - unitMinor) > 1e-6) {
      throw new AppError('Item unitPrice supports at most 2 decimal places', 400, 'VALIDATION_ERROR');
    }

    const lineMinor = unitMinor * item.quantity;
    totalMinor += lineMinor;

    return {
      name: item.name,
      quantity: item.quantity,
      unitPrice: Number((unitMinor / 100).toFixed(2)),
      lineTotal: Number((lineMinor / 100).toFixed(2)),
    };
  });

  if (totalMinor <= 0) {
    throw new AppError('Order total must be greater than zero', 400, 'VALIDATION_ERROR');
  }

  return {
    normalizedItems,
    totalDecimal: (totalMinor / 100).toFixed(2),
  };
}

function hashCreatePayload(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function resolveIdempotencyReplay({ userId, key, requestHash }) {
  const existing = await prisma.idempotencyKey.findUnique({
    where: {
      userId_method_path_key: {
        userId,
        method: 'POST',
        path: ORDERS_CREATE_PATH,
        key,
      },
    },
  });

  if (!existing) {
    return null;
  }

  if (existing.requestHash !== requestHash) {
    throw new AppError(
      'Idempotency-Key was already used with a different request payload',
      409,
      'IDEMPOTENCY_KEY_REUSED',
    );
  }

  if (existing.responseBody && existing.statusCode) {
    return {
      statusCode: existing.statusCode,
      body: existing.responseBody,
      replayed: true,
    };
  }

  throw new AppError(
    'A request with this Idempotency-Key is currently being processed',
    409,
    'IDEMPOTENCY_IN_PROGRESS',
  );
}

export async function createOrder({ user, input, idempotencyKey }) {
  if (!user.customerId) {
    throw new AppError('Customer profile required to place orders', 403, 'FORBIDDEN');
  }

  if (idempotencyKey !== undefined && (idempotencyKey.length === 0 || idempotencyKey.length > 255)) {
    throw new AppError('Invalid Idempotency-Key header', 400, 'INVALID_IDEMPOTENCY_KEY');
  }

  const { normalizedItems, totalDecimal } = normalizeItemsAndTotal(input.items);
  const currency = input.currency ?? 'INR';

  const requestHash = idempotencyKey
    ? hashCreatePayload({
        restaurantId: input.restaurantId,
        items: normalizedItems,
        deliveryAddress: input.deliveryAddress ?? null,
        deliveryLat: input.deliveryLat ?? null,
        deliveryLng: input.deliveryLng ?? null,
        currency,
      })
    : null;

  if (idempotencyKey) {
    const replay = await resolveIdempotencyReplay({
      userId: user.id,
      key: idempotencyKey,
      requestHash,
    });
    if (replay) {
      return replay;
    }
  }

  try {
    const responseBody = await prisma.$transaction(async (tx) => {
      let idempotencyRecord = null;
      if (idempotencyKey) {
        idempotencyRecord = await tx.idempotencyKey.create({
          data: {
            userId: user.id,
            method: 'POST',
            path: ORDERS_CREATE_PATH,
            key: idempotencyKey,
            requestHash,
            expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
          },
          select: { id: true },
        });
      }

      const [restaurant, customer] = await Promise.all([
        tx.restaurant.findUnique({
          where: { id: input.restaurantId },
          select: { id: true, isOpen: true, avgPrepMinutes: true },
        }),
        tx.customer.findUnique({
          where: { id: user.customerId },
          select: { id: true, defaultAddress: true, defaultLat: true, defaultLng: true },
        }),
      ]);

      if (!restaurant) {
        throw new AppError('Restaurant not found', 404, 'RESTAURANT_NOT_FOUND');
      }

      if (!restaurant.isOpen) {
        throw new AppError('Restaurant is currently closed', 409, 'RESTAURANT_CLOSED');
      }

      const deliveryLat = input.deliveryLat ?? customer?.defaultLat;
      const deliveryLng = input.deliveryLng ?? customer?.defaultLng;
      const deliveryAddress = input.deliveryAddress ?? customer?.defaultAddress ?? null;

      if (deliveryLat === null || deliveryLat === undefined || deliveryLng === null || deliveryLng === undefined) {
        throw new AppError(
          'Delivery coordinates are required (provide deliveryLat/deliveryLng or set customer defaults)',
          400,
          'VALIDATION_ERROR',
        );
      }

      const createdOrder = await tx.order.create({
        data: {
          customerId: user.customerId,
          restaurantId: restaurant.id,
          status: 'PLACED',
          paymentStatus: 'PENDING',
          items: normalizedItems,
          total: totalDecimal,
          currency,
          deliveryAddress,
          deliveryLat,
          deliveryLng,
          estimatedPrepMinutes: restaurant.avgPrepMinutes,
          statusHistory: {
            create: {
              fromStatus: null,
              toStatus: 'PLACED',
              changedByUserId: user.id,
              changedByRole: 'CUSTOMER',
            },
          },
        },
        select: ORDER_SELECT,
      });

      const body = { order: toOrderResponse(createdOrder) };

      if (idempotencyRecord) {
        await tx.idempotencyKey.update({
          where: { id: idempotencyRecord.id },
          data: {
            statusCode: 201,
            resourceId: createdOrder.id,
            responseBody: body,
          },
        });
      }

      return body;
    });

    return {
      statusCode: 201,
      body: responseBody,
      replayed: false,
    };
  } catch (error) {
    if (error?.code === 'P2002' && idempotencyKey) {
      const replay = await resolveIdempotencyReplay({
        userId: user.id,
        key: idempotencyKey,
        requestHash,
      });
      if (replay) {
        return replay;
      }
    }
    throw error;
  }
}

export async function updateOrderStatus({ orderId, toStatus, reason, user }) {
  const updatedOrder = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        customerId: true,
        restaurantId: true,
        status: true,
        paymentStatus: true,
        assignments: {
          where: { status: { in: ['ASSIGNED', 'PICKED_UP'] } },
          select: { riderId: true },
        },
      },
    });

    if (!order) {
      throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
    }

    assertValidTransition(order.status, toStatus);

    const hasActiveRiderAssignment =
      Boolean(user.riderId) && order.assignments.some((a) => a.riderId === user.riderId);

    assertCanTransitionOrder({
      order,
      toStatus,
      user,
      hasActiveRiderAssignment,
    });

    if (toStatus === 'ACCEPTED' && order.paymentStatus !== 'SUCCEEDED') {
      throw new AppError('Payment must succeed before accepting an order', 409, 'PAYMENT_REQUIRED');
    }

    const now = new Date();
    const updateData = { status: toStatus };

    if (toStatus === 'READY') updateData.readyAt = now;
    if (toStatus === 'PICKED_UP') updateData.pickedUpAt = now;
    if (toStatus === 'DELIVERED') updateData.deliveredAt = now;
    if (toStatus === 'CANCELLED') {
      updateData.cancelledAt = now;
      updateData.cancellationReason = reason ?? null;
    }

    const updateResult = await tx.order.updateMany({
      where: { id: order.id, status: order.status },
      data: updateData,
    });

    if (updateResult.count !== 1) {
      throw new AppError('Order status changed concurrently; please retry', 409, 'ORDER_STATE_CONFLICT');
    }

    await tx.orderStatusHistory.create({
      data: {
        orderId: order.id,
        fromStatus: order.status,
        toStatus,
        changedByUserId: user.id,
        changedByRole: user.role.toUpperCase(),
        reason: reason ?? null,
      },
    });

    if (toStatus === 'READY') {
      await tx.outboxEvent.create({
        data: {
          aggregateType: 'order',
          aggregateId: order.id,
          eventType: 'order.ready',
          payload: {
            orderId: order.id,
            restaurantId: order.restaurantId,
            readyAt: now.toISOString(),
          },
          status: 'PENDING',
        },
      });
    }

    if (toStatus === 'PICKED_UP') {
      await tx.orderAssignment.updateMany({
        where: { orderId: order.id, status: 'ASSIGNED' },
        data: { status: 'PICKED_UP', pickedUpAt: now },
      });
    }

    if ((toStatus === 'DELIVERED' || toStatus === 'CANCELLED') && order.assignments.length > 0) {
      const assignedRiderIds = Array.from(new Set(order.assignments.map((a) => a.riderId)));
      await tx.orderAssignment.updateMany({
        where: { orderId: order.id, status: { in: ['ASSIGNED', 'PICKED_UP'] } },
        data:
          toStatus === 'DELIVERED'
            ? { status: 'DELIVERED', deliveredAt: now }
            : { status: 'CANCELLED', cancelledAt: now },
      });

      for (const assignedRiderId of assignedRiderIds) {
        await tx.$executeRaw`
          UPDATE "riders"
          SET
            "active_load" = GREATEST("active_load" - 1, 0),
            "status" = CASE
              WHEN "status" = 'BUSY' AND GREATEST("active_load" - 1, 0) < "capacity" THEN 'AVAILABLE'::"RiderStatus"
              ELSE "status"
            END,
            "updated_at" = ${now}
          WHERE "id" = ${assignedRiderId}::uuid
        `;
      }
    }

    if (toStatus === 'CANCELLED') {
      await tx.dispatchOffer.updateMany({
        where: { orderId: order.id, status: 'PENDING' },
        data: { status: 'CANCELLED', respondedAt: now },
      });
    }

    return tx.order.findUnique({
      where: { id: order.id },
      select: ORDER_SELECT,
    });
  });

  const formatted = toOrderResponse(updatedOrder);
  emitOrderStatusUpdate(formatted.id, {
    status: formatted.status,
    payment_status: formatted.paymentStatus,
    ready_at: formatted.readyAt,
    picked_up_at: formatted.pickedUpAt,
    delivered_at: formatted.deliveredAt,
    cancelled_at: formatted.cancelledAt,
    updated_at: formatted.updatedAt,
  });

  return { order: formatted };
}

export async function getOrderById({ orderId, user }) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      ...ORDER_SELECT,
      assignments: {
        select: { riderId: true },
      },
    },
  });

  if (!order) {
    throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  }

  const isAuthorized =
    user.role === 'admin' ||
    (user.role === 'customer' && order.customerId === user.customerId) ||
    (user.role === 'restaurant' && order.restaurantId === user.restaurantId) ||
    (user.role === 'rider' &&
      Boolean(user.riderId) &&
      order.assignments.some((a) => a.riderId === user.riderId));

  if (!isAuthorized) {
    throw new AppError('You are not authorized to view this order', 403, 'FORBIDDEN');
  }

  return { order: toOrderResponse(order) };
}
