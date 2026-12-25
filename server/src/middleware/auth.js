import { prisma } from '../config/prisma.js';
import { AppError } from '../utils/AppError.js';
import { verifyAccessToken } from '../utils/jwt.js';

const USER_AUTH_SELECT = {
  id: true,
  email: true,
  name: true,
  phone: true,
  role: true,
  isActive: true,
  customerProfile: { select: { id: true } },
  restaurantProfile: { select: { id: true } },
  riderProfile: { select: { id: true } },
};

export async function requireAuth(req, _res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return next(new AppError('Authentication token required', 401, 'UNAUTHENTICATED'));
  }

  const token = header.slice(7).trim();
  if (!token) {
    return next(new AppError('Authentication token required', 401, 'UNAUTHENTICATED'));
  }

  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch (error) {
    const isExpired = error?.name === 'TokenExpiredError';
    return next(
      new AppError(
        isExpired ? 'Authentication token expired' : 'Invalid authentication token',
        401,
        isExpired ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN',
      ),
    );
  }

  if (!payload?.sub || typeof payload.sub !== 'string') {
    return next(new AppError('Invalid authentication token', 401, 'INVALID_TOKEN'));
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: USER_AUTH_SELECT,
    });

    if (!user || !user.isActive) {
      return next(new AppError('Invalid authentication token', 401, 'INVALID_TOKEN'));
    }

    req.user = {
      id: user.id,
      email: user.email,
      name: user.name,
      phone: user.phone,
      role: user.role.toLowerCase(),
      customerId: user.customerProfile?.id ?? null,
      restaurantId: user.restaurantProfile?.id ?? null,
      riderId: user.riderProfile?.id ?? null,
    };

    return next();
  } catch (error) {
    return next(error);
  }
}

export function requireRole(...allowedRoles) {
  const normalizedAllowed = new Set(allowedRoles.map((role) => role.toLowerCase()));

  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError('Authentication token required', 401, 'UNAUTHENTICATED'));
    }

    if (!normalizedAllowed.has(req.user.role)) {
      return next(new AppError('Insufficient permissions', 403, 'FORBIDDEN'));
    }

    return next();
  };
}
