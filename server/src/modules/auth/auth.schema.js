import { z } from 'zod';

const latSchema = z.number().finite().min(-90).max(90);
const lngSchema = z.number().finite().min(-180).max(180);

export const registerSchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    email: z.string().trim().toLowerCase().email().max(255),
    password: z.string().min(8).max(128),
    phone: z.string().trim().min(7).max(20).optional(),
    role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
    defaultAddress: z.string().trim().min(2).max(300).optional(),
    defaultLat: latSchema.optional(),
    defaultLng: lngSchema.optional(),
    restaurantName: z.string().trim().min(2).max(150).optional(),
    address: z.string().trim().min(2).max(300).optional(),
    lat: latSchema.optional(),
    lng: lngSchema.optional(),
    avgPrepMinutes: z.number().int().min(1).max(180).optional(),
    capacity: z.number().int().min(1).max(10).optional(),
    vehicleType: z.string().trim().min(2).max(50).optional(),
  })
  .superRefine((data, ctx) => {
    if ((data.defaultLat === undefined) !== (data.defaultLng === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultLat'],
        message: 'defaultLat and defaultLng must both be provided together',
      });
    }

    if (data.role === 'restaurant' && (data.lat === undefined || data.lng === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['lat'],
        message: 'Restaurant registration requires lat and lng coordinates',
      });
    }
  });

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(255),
  password: z.string().min(1).max(128),
});
