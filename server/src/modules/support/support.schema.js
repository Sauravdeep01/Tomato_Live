import { z } from 'zod';

export const supportAskSchema = z
  .object({
    orderId: z.string().uuid('Invalid orderId').optional(),
    order_id: z.string().uuid('Invalid order_id').optional(),
    question: z.string().trim().min(2, 'Question is required').max(500),
  })
  .superRefine((data, ctx) => {
    if (!data.orderId && !data.order_id) {
      ctx.addIssue({
        code: 'custom',
        path: ['orderId'],
        message: 'orderId is required',
      });
    }
  })
  .transform((data) => ({
    orderId: data.orderId ?? data.order_id,
    question: data.question,
  }));
