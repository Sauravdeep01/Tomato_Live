import { z } from 'zod';

const latSchema = z.number().finite().min(-90).max(90);
const lngSchema = z.number().finite().min(-180).max(180);

const orderItemSchema = z.object({
  name: z.string().trim().min(1).max(120),
  quantity: z.number().int().min(1).max(50),
  unitPrice: z.number().finite().positive().max(100_000),
});

export const orderIdParamSchema = z.object({
  id: z.string().uuid('Invalid order ID'),
});

export const createOrderSchema = z
  .object({
    restaurantId: z.string().uuid('Invalid restaurant ID'),
    items: z.array(orderItemSchema).min(1, 'At least one item is required').max(100),
    deliveryAddress: z.string().trim().min(2).max(300).optional(),
    deliveryLat: latSchema.optional(),
    deliveryLng: lngSchema.optional(),
    currency: z.string().trim().toUpperCase().length(3).optional(),
  })
  .superRefine((data, ctx) => {
    if ((data.deliveryLat === undefined) !== (data.deliveryLng === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['deliveryLat'],
        message: 'deliveryLat and deliveryLng must both be provided together',
      });
    }
  });

export const updateOrderStatusSchema = z.object({
  status: z.preprocess(
    (val) => (typeof val === 'string' ? val.trim().toUpperCase() : val),
    z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  ),
  reason: z.string().trim().min(1).max(300).optional(),
});
