import { z } from 'zod';

export const riderIdParamSchema = z.object({
  id: z.string().uuid('Invalid rider ID'),
});

export const offerActionParamSchema = z.object({
  id: z.string().uuid('Invalid rider ID'),
  offerId: z.string().uuid('Invalid offer ID'),
});

export const updateLocationSchema = z.object({
  lat: z.number().finite().min(-90, 'lat must be between -90 and 90').max(90, 'lat must be between -90 and 90'),
  lng: z.number().finite().min(-180, 'lng must be between -180 and 180').max(180, 'lng must be between -180 and 180'),
});
