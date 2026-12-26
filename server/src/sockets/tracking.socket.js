import { Server } from 'socket.io';
import { z } from 'zod';
import { prisma } from '../config/prisma.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { logger } from '../utils/logger.js';
import { updateLocationSchema } from '../modules/riders/rider.schema.js';
import { calculateOrderEta } from '../modules/tracking/eta.service.js';
import { getOrderTrackingSnapshot } from '../modules/tracking/tracking.service.js';

const orderIdSchema = z.string().uuid('Invalid orderId');

let ioInstance = null;

export function orderRoom(orderId) {
  return `order:${orderId}`;
}

export function getTrackingIo() {
  return ioInstance;
}

const SOCKET_USER_SELECT = {
  id: true,
  role: true,
  isActive: true,
  customerProfile: { select: { id: true } },
  restaurantProfile: { select: { id: true } },
  riderProfile: { select: { id: true } },
};

function extractHandshakeToken(socket) {
  const authToken = socket.handshake.auth?.token;
  if (typeof authToken === 'string' && authToken.trim()) {
    return authToken.startsWith('Bearer ') ? authToken.slice(7).trim() : authToken.trim();
  }

  const header = socket.handshake.headers?.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }

  return null;
}

export function emitOrderStatusUpdate(orderId, payload) {
  if (!ioInstance) return;
  ioInstance.to(orderRoom(orderId)).emit('tracking:status', {
    order_id: orderId,
    ...payload,
  });
}

export async function broadcastRiderLocationToActiveOrders(
  { riderId, lat, lng, updatedAt },
  deps = {},
) {
  const io = deps.io ?? ioInstance;
  if (!io) return 0;

  const db = deps.prisma ?? prisma;
  const now = updatedAt ? new Date(updatedAt) : new Date();

  const assignments = await db.orderAssignment.findMany({
    where: {
      riderId,
      status: { in: ['ASSIGNED', 'PICKED_UP'] },
    },
    select: {
      orderId: true,
      batchId: true,
      order: {
        select: {
          id: true,
          status: true,
          deliveryLat: true,
          deliveryLng: true,
          estimatedPrepMinutes: true,
          createdAt: true,
          deliveredAt: true,
          restaurant: { select: { lat: true, lng: true } },
        },
      },
    },
  });

  if (assignments.length === 0) {
    return 0;
  }

  for (const assignment of assignments) {
    const order = assignment.order;
    const eta = calculateOrderEta({
      orderStatus: order.status,
      restaurantLoc: { lat: order.restaurant.lat, lng: order.restaurant.lng },
      deliveryLoc: { lat: order.deliveryLat, lng: order.deliveryLng },
      riderLoc: { lat, lng },
      estimatedPrepMinutes: order.estimatedPrepMinutes,
      createdAt: order.createdAt,
      deliveredAt: order.deliveredAt,
      now,
    });

    if (eta?.estimated_delivery_at) {
      db.order
        .update({
          where: { id: order.id },
          data: { estimatedDeliveryAt: new Date(eta.estimated_delivery_at) },
        })
        .catch(() => {});
    }

    io.to(orderRoom(order.id)).emit('tracking:location', {
      order_id: order.id,
      rider_id: riderId,
      batch_id: assignment.batchId,
      lat,
      lng,
      updated_at: now.toISOString(),
      online: true,
      eta,
    });
  }

  return assignments.length;
}

export function attachTrackingSocket(httpServer, { updateRiderLocationFn } = {}) {
  if (ioInstance) {
    return ioInstance;
  }

  ioInstance = new Server(httpServer, {
    cors: {
      origin: process.env.SOCKET_CORS_ORIGIN || '*',
      methods: ['GET', 'POST'],
    },
    connectionStateRecovery: {
      maxDisconnectionDuration: 2 * 60 * 1000,
    },
  });

  ioInstance.use(async (socket, next) => {
    const token = extractHandshakeToken(socket);
    if (!token) {
      return next(new Error('UNAUTHENTICATED'));
    }

    let payload;
    try {
      payload = verifyAccessToken(token);
    } catch {
      return next(new Error('INVALID_TOKEN'));
    }

    if (!payload?.sub || typeof payload.sub !== 'string') {
      return next(new Error('INVALID_TOKEN'));
    }

    try {
      const user = await prisma.user.findUnique({
        where: { id: payload.sub },
        select: SOCKET_USER_SELECT,
      });

      if (!user || !user.isActive) {
        return next(new Error('INVALID_TOKEN'));
      }

      socket.data.user = {
        id: user.id,
        role: user.role.toLowerCase(),
        customerId: user.customerProfile?.id ?? null,
        restaurantId: user.restaurantProfile?.id ?? null,
        riderId: user.riderProfile?.id ?? null,
      };

      return next();
    } catch {
      return next(new Error('AUTH_ERROR'));
    }
  });

  ioInstance.on('connection', (socket) => {
    socket.on('order:subscribe', async (payload, ack) => {
      const parsed = orderIdSchema.safeParse(payload?.orderId ?? payload?.order_id);
      if (!parsed.success) {
        const err = { code: 'VALIDATION_ERROR', message: 'Valid orderId is required' };
        socket.emit('tracking:error', err);
        if (typeof ack === 'function') ack({ ok: false, error: err });
        return;
      }

      const orderId = parsed.data;
      try {
        const snapshot = await getOrderTrackingSnapshot({
          orderId,
          user: socket.data.user,
        });
        await socket.join(orderRoom(orderId));
        socket.emit('tracking:snapshot', snapshot);
        if (typeof ack === 'function') {
          ack({ ok: true, room: orderRoom(orderId), snapshot });
        }
      } catch (error) {
        const err = {
          code: error.code || 'INTERNAL_SERVER_ERROR',
          message: error.statusCode ? error.message : 'Unable to subscribe to order',
        };
        socket.emit('tracking:error', err);
        if (typeof ack === 'function') ack({ ok: false, error: err });
      }
    });

    socket.on('order:unsubscribe', async (payload, ack) => {
      const parsed = orderIdSchema.safeParse(payload?.orderId ?? payload?.order_id);
      if (parsed.success) {
        await socket.leave(orderRoom(parsed.data));
      }
      if (typeof ack === 'function') ack({ ok: parsed.success });
    });

    socket.on('rider:location', async (payload, ack) => {
      const user = socket.data.user;
      if (user.role !== 'rider' || !user.riderId) {
        const err = { code: 'FORBIDDEN', message: 'Only riders can publish location updates' };
        socket.emit('tracking:error', err);
        if (typeof ack === 'function') ack({ ok: false, error: err });
        return;
      }

      const parsed = updateLocationSchema.safeParse(payload);
      if (!parsed.success) {
        const err = { code: 'VALIDATION_ERROR', message: 'Valid lat and lng are required' };
        socket.emit('tracking:error', err);
        if (typeof ack === 'function') ack({ ok: false, error: err });
        return;
      }

      try {
        const updater =
          updateRiderLocationFn ??
          (await import('../modules/riders/rider.service.js')).updateRiderLocation;

        const location = await updater({
          riderId: user.riderId,
          lat: parsed.data.lat,
          lng: parsed.data.lng,
          user,
        });

        if (typeof ack === 'function') ack({ ok: true, location });
      } catch (error) {
        const err = {
          code: error.code || 'INTERNAL_SERVER_ERROR',
          message: error.statusCode ? error.message : 'Location update failed',
        };
        logger.error('socket_rider_location_error', { code: err.code });
        if (typeof ack === 'function') ack({ ok: false, error: err });
      }
    });
  });

  return ioInstance;
}

export async function closeTrackingSocket() {
  if (!ioInstance) return;
  const current = ioInstance;
  ioInstance = null;
  await new Promise((resolve) => current.close(() => resolve()));
}
