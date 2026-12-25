import { updateRiderLocation } from './rider.service.js';

export async function updateLocationController(req, res, next) {
  try {
    const result = await updateRiderLocation({
      riderId: req.validated.params.id,
      lat: req.body.lat,
      lng: req.body.lng,
      user: req.user,
    });

    return res.status(200).json(result);
  } catch (error) {
    return next(error);
  }
}
