import { AppError } from '../../utils/AppError.js';

export const ALLOWED_TRANSITIONS = Object.freeze({
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
});

export function assertValidTransition(fromStatus, toStatus) {
  const allowed = ALLOWED_TRANSITIONS[fromStatus] ?? [];
  if (!allowed.includes(toStatus)) {
    throw new AppError(
      `Invalid order transition from ${fromStatus} to ${toStatus}`,
      409,
      'INVALID_ORDER_TRANSITION',
    );
  }
}

export function assertCanTransitionOrder({ order, toStatus, user, hasActiveRiderAssignment }) {
  if (user.role === 'admin') {
    return;
  }

  if (toStatus === 'ACCEPTED' || toStatus === 'READY') {
    if (user.role !== 'restaurant' || order.restaurantId !== user.restaurantId) {
      throw new AppError('Only the owning restaurant can perform this transition', 403, 'FORBIDDEN');
    }
    return;
  }

  if (toStatus === 'PICKED_UP' || toStatus === 'DELIVERED') {
    if (user.role !== 'rider' || !hasActiveRiderAssignment) {
      throw new AppError('Only the assigned rider can perform this transition', 403, 'FORBIDDEN');
    }
    return;
  }

  if (toStatus === 'CANCELLED') {
    if (user.role === 'customer' && order.customerId === user.customerId && order.status === 'PLACED') {
      return;
    }

    if (user.role === 'restaurant' && order.restaurantId === user.restaurantId) {
      return;
    }

    throw new AppError('You are not authorized to cancel this order in its current state', 403, 'FORBIDDEN');
  }

  throw new AppError('Insufficient permissions', 403, 'FORBIDDEN');
}
