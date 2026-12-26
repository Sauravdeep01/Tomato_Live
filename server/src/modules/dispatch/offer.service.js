import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';
import { emitOrderStatusUpdate } from '../../sockets/tracking.socket.js';

export async function listRiderOffers({ riderId, user, now = new Date() }) {
  if (!user.riderId || user.riderId !== riderId) {
    throw new AppError('Riders can only view their own offers', 403, 'FORBIDDEN');
  }

  const offers = await prisma.dispatchOffer.findMany({
    where: {
      riderId,
      status: 'PENDING',
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      orderId: true,
      status: true,
      distanceMeters: true,
      rankingScore: true,
      surgeMultiplier: true,
      expiresAt: true,
    },
  });

  return {
    offers: offers.map((offer) => ({
      offer_id: offer.id,
      order_id: offer.orderId,
      status: offer.status,
      distance_meters: offer.distanceMeters,
      ranking_score: offer.rankingScore,
      surge_multiplier: offer.surgeMultiplier,
      expires_at: offer.expiresAt.toISOString(),
    })),
  };
}

export async function acceptRiderOffer({ riderId, offerId, user, now = new Date() }) {
  if (!user.riderId || user.riderId !== riderId) {
    throw new AppError('Riders can only accept their own offers', 403, 'FORBIDDEN');
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const [rider] = await tx.$queryRaw`
        SELECT r."id", r."capacity", r."active_load" AS "activeLoad", r."status", u."is_active" AS "isActive"
        FROM "riders" r
        JOIN "users" u ON u."id" = r."user_id"
        WHERE r."id" = ${riderId}::uuid
        FOR UPDATE OF r
      `;

      if (!rider) {
        throw new AppError('Rider not found', 404, 'RIDER_NOT_FOUND');
      }

      if (!rider.isActive) {
        throw new AppError('Rider account is inactive', 403, 'FORBIDDEN');
      }

      const [offer] = await tx.$queryRaw`
        SELECT "id", "order_id" AS "orderId", "rider_id" AS "riderId", "status", "expires_at" AS "expiresAt"
        FROM "dispatch_offers"
        WHERE "id" = ${offerId}::uuid
        FOR UPDATE
      `;

      if (!offer) {
        throw new AppError('Offer not found', 404, 'OFFER_NOT_FOUND');
      }

      if (offer.riderId !== riderId) {
        throw new AppError('Offer does not belong to this rider', 403, 'FORBIDDEN');
      }

      if (offer.status === 'ACCEPTED') {
        const existingAssignment = await tx.orderAssignment.findUnique({
          where: { offerId: offer.id },
          select: { id: true, orderId: true, riderId: true, status: true, assignedAt: true },
        });

        if (existingAssignment && existingAssignment.riderId === riderId) {
          return {
            accepted: true,
            duplicate: true,
            offer_id: offer.id,
            order_id: offer.orderId,
            rider_id: riderId,
            assignment: existingAssignment,
          };
        }

        throw new AppError('Offer has already been accepted', 409, 'OFFER_NOT_PENDING');
      }

      if (offer.status !== 'PENDING') {
        throw new AppError(`Offer is no longer pending (${offer.status})`, 409, 'OFFER_NOT_PENDING');
      }

      if (new Date(offer.expiresAt) <= now) {
        await tx.dispatchOffer.update({
          where: { id: offer.id },
          data: { status: 'EXPIRED', respondedAt: now },
        });
        throw new AppError('Offer has expired', 409, 'OFFER_EXPIRED');
      }

      const [order] = await tx.$queryRaw`
        SELECT "id", "status", "payment_status" AS "paymentStatus"
        FROM "orders"
        WHERE "id" = ${offer.orderId}::uuid
        FOR UPDATE
      `;

      if (!order) {
        throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
      }

      if (order.status !== 'READY') {
        throw new AppError(`Order cannot be accepted in status ${order.status}`, 409, 'ORDER_NOT_READY');
      }

      const existingOrderAssignment = await tx.orderAssignment.findFirst({
        where: { orderId: order.id, status: { in: ['ASSIGNED', 'PICKED_UP'] } },
        select: { id: true },
      });

      if (existingOrderAssignment) {
        throw new AppError('Order has already been assigned to another rider', 409, 'ORDER_ALREADY_ASSIGNED');
      }

      if (rider.activeLoad >= rider.capacity) {
        throw new AppError('Rider has reached maximum delivery capacity', 409, 'RIDER_CAPACITY_EXCEEDED');
      }

      const newLoad = rider.activeLoad + 1;
      const riderUpdate = await tx.rider.updateMany({
        where: { id: riderId, activeLoad: { lt: rider.capacity } },
        data: {
          activeLoad: { increment: 1 },
          status: newLoad >= rider.capacity ? 'BUSY' : 'AVAILABLE',
        },
      });

      if (riderUpdate.count !== 1) {
        throw new AppError('Rider has reached maximum delivery capacity', 409, 'RIDER_CAPACITY_EXCEEDED');
      }

      await tx.dispatchOffer.update({
        where: { id: offer.id },
        data: { status: 'ACCEPTED', respondedAt: now },
      });

      await tx.dispatchOffer.updateMany({
        where: {
          orderId: order.id,
          id: { not: offer.id },
          status: 'PENDING',
        },
        data: { status: 'CANCELLED', respondedAt: now },
      });

      const assignment = await tx.orderAssignment.create({
        data: {
          orderId: order.id,
          riderId,
          offerId: offer.id,
          status: 'ASSIGNED',
          assignedAt: now,
        },
        select: {
          id: true,
          orderId: true,
          riderId: true,
          offerId: true,
          status: true,
          assignedAt: true,
        },
      });

      return {
        accepted: true,
        duplicate: false,
        offer_id: offer.id,
        order_id: order.id,
        rider_id: riderId,
        active_load: newLoad,
        capacity: rider.capacity,
        assignment,
      };
    });

    if (!result.duplicate) {
      logger.info('dispatch_offer_accepted', {
        offerId: result.offer_id,
        orderId: result.order_id,
        riderId: result.rider_id,
      });
      emitOrderStatusUpdate(result.order_id, {
        status: 'READY',
        assignment: {
          id: result.assignment.id,
          rider_id: result.rider_id,
          status: result.assignment.status,
          assigned_at: result.assignment.assignedAt,
        },
        updated_at: new Date().toISOString(),
      });
    }

    return result;
  } catch (error) {
    if (error?.code === 'P2002') {
      throw new AppError('Order has already been assigned to another rider', 409, 'ORDER_ALREADY_ASSIGNED');
    }
    throw error;
  }
}
