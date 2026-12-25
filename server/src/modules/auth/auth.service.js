import bcrypt from 'bcrypt';
import { prisma } from '../../config/prisma.js';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';
import { signAccessToken } from '../../utils/jwt.js';

const PUBLIC_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  phone: true,
  role: true,
  isActive: true,
  createdAt: true,
  customerProfile: { select: { id: true, defaultAddress: true, defaultLat: true, defaultLng: true } },
  restaurantProfile: {
    select: { id: true, name: true, address: true, lat: true, lng: true, isOpen: true, avgPrepMinutes: true },
  },
  riderProfile: {
    select: { id: true, capacity: true, activeLoad: true, status: true, vehicleType: true },
  },
};

function toPublicUser(user) {
  const base = {
    id: user.id,
    email: user.email,
    name: user.name,
    phone: user.phone,
    role: user.role.toLowerCase(),
    isActive: user.isActive,
    createdAt: user.createdAt,
  };

  if (user.customerProfile) {
    base.customerId = user.customerProfile.id;
    base.customer = user.customerProfile;
  } else if (user.restaurantProfile) {
    base.restaurantId = user.restaurantProfile.id;
    base.restaurant = user.restaurantProfile;
  } else if (user.riderProfile) {
    base.riderId = user.riderProfile.id;
    base.rider = {
      ...user.riderProfile,
      status: user.riderProfile.status.toLowerCase(),
    };
  }

  return base;
}

export async function registerUser(input) {
  if (input.role === 'admin') {
    throw new AppError('Admin accounts cannot be self-registered', 403, 'FORBIDDEN');
  }

  const existing = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true },
  });

  if (existing) {
    throw new AppError('Email is already registered', 409, 'EMAIL_ALREADY_EXISTS');
  }

  const passwordHash = await bcrypt.hash(input.password, env.bcryptRounds);
  const roleEnum = input.role.toUpperCase();

  try {
    const profileData =
      input.role === 'customer'
        ? {
            customerProfile: {
              create: {
                defaultAddress: input.defaultAddress ?? null,
                defaultLat: input.defaultLat ?? null,
                defaultLng: input.defaultLng ?? null,
              },
            },
          }
        : input.role === 'restaurant'
          ? {
              restaurantProfile: {
                create: {
                  name: input.restaurantName ?? input.name,
                  address: input.address ?? null,
                  lat: input.lat,
                  lng: input.lng,
                  avgPrepMinutes: input.avgPrepMinutes ?? 15,
                },
              },
            }
          : {
              riderProfile: {
                create: {
                  capacity: input.capacity ?? 2,
                  vehicleType: input.vehicleType ?? null,
                },
              },
            };

    const user = await prisma.user.create({
      data: {
        email: input.email,
        passwordHash,
        name: input.name,
        phone: input.phone ?? null,
        role: roleEnum,
        ...profileData,
      },
      select: PUBLIC_USER_SELECT,
    });

    const token = signAccessToken({ userId: user.id, role: user.role });
    return { user: toPublicUser(user), token };
  } catch (error) {
    if (error?.code === 'P2002') {
      throw new AppError('Email is already registered', 409, 'EMAIL_ALREADY_EXISTS');
    }
    throw error;
  }
}

export async function loginUser({ email, password }) {
  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      ...PUBLIC_USER_SELECT,
      passwordHash: true,
    },
  });

  if (!user || !user.isActive) {
    throw new AppError('Invalid email or password', 401, 'INVALID_CREDENTIALS');
  }

  const passwordMatches = await bcrypt.compare(password, user.passwordHash);
  if (!passwordMatches) {
    throw new AppError('Invalid email or password', 401, 'INVALID_CREDENTIALS');
  }

  const token = signAccessToken({ userId: user.id, role: user.role });
  return { user: toPublicUser(user), token };
}

export async function getCurrentUser(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: PUBLIC_USER_SELECT,
  });

  if (!user || !user.isActive) {
    throw new AppError('User not found', 404, 'USER_NOT_FOUND');
  }

  return toPublicUser(user);
}

export async function listUsers() {
  const users = await prisma.user.findMany({
    select: PUBLIC_USER_SELECT,
    orderBy: { createdAt: 'desc' },
    take: 100,
  });

  return users.map(toPublicUser);
}
