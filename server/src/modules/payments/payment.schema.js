import { z } from 'zod';

export const paymentSucceededWebhookSchema = z.object({
  id: z.string().trim().min(1, 'Event id is required').max(255),
  type: z.literal('payment.succeeded'),
  data: z.object({
    order_id: z.string().uuid('Invalid order_id'),
    amount: z.number().finite().positive('Amount must be positive'),
  }),
});

export const baseWebhookEnvelopeSchema = z.object({
  id: z.string().trim().min(1, 'Event id is required').max(255),
  type: z.string().trim().min(1, 'Event type is required').max(100),
  data: z.record(z.string(), z.unknown()).optional(),
});
