import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/AppError.js';

function toMinorUnits(value, label) {
  const numeric = Number(value);
  const minor = Math.round(numeric * 100);
  if (!Number.isSafeInteger(minor) || minor < 0 || Math.abs(numeric * 100 - minor) > 1e-6) {
    throw new AppError(`Invalid ${label}`, 400, 'INVALID_PAYMENT_AMOUNT');
  }
  return minor;
}

export async function processPaymentSucceededEvent({ event, signatureTimestamp }) {
  const eventId = event.id;
  const orderId = event.data.order_id;
  const receivedMinor = toMinorUnits(event.data.amount, 'payment amount');
  const amountDecimal = (receivedMinor / 100).toFixed(2);

  try {
    return await prisma.$transaction(async (tx) => {
      const existingEvent = await tx.paymentEvent.findUnique({
        where: { eventId },
        select: { id: true, orderId: true, paymentId: true },
      });

      if (existingEvent) {
        return {
          received: true,
          duplicate: true,
          eventId,
          orderId: existingEvent.orderId,
          paymentId: existingEvent.paymentId,
        };
      }

      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: { id: true, total: true, currency: true, paymentStatus: true, status: true },
      });

      if (!order) {
        throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
      }

      const expectedMinor = toMinorUnits(order.total, 'order total');
      if (receivedMinor !== expectedMinor) {
        throw new AppError('Payment amount does not match order total', 400, 'PAYMENT_AMOUNT_MISMATCH');
      }

      const now = new Date();
      const payment = await tx.payment.create({
        data: {
          orderId: order.id,
          providerEventId: eventId,
          amount: amountDecimal,
          currency: order.currency,
          status: 'SUCCEEDED',
          paidAt: now,
        },
        select: { id: true, status: true },
      });

      await tx.paymentEvent.create({
        data: {
          eventId,
          eventType: event.type,
          orderId: order.id,
          paymentId: payment.id,
          amount: amountDecimal,
          payload: event,
          signatureTimestamp: new Date(signatureTimestamp * 1000),
        },
      });

      if (order.paymentStatus !== 'SUCCEEDED') {
        await tx.order.updateMany({
          where: { id: order.id, paymentStatus: { not: 'SUCCEEDED' } },
          data: { paymentStatus: 'SUCCEEDED' },
        });
      }

      return {
        received: true,
        duplicate: false,
        eventId,
        orderId: order.id,
        paymentId: payment.id,
        paymentStatus: 'SUCCEEDED',
      };
    });
  } catch (error) {
    if (error?.code === 'P2002') {
      const existingEvent = await prisma.paymentEvent.findUnique({
        where: { eventId },
        select: { orderId: true, paymentId: true },
      });

      if (existingEvent) {
        return {
          received: true,
          duplicate: true,
          eventId,
          orderId: existingEvent.orderId,
          paymentId: existingEvent.paymentId,
        };
      }
    }
    throw error;
  }
}
