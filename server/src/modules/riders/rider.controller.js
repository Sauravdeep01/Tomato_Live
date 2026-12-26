import { updateRiderLocation } from './rider.service.js';
import { acceptRiderOffer, listRiderOffers } from '../dispatch/offer.service.js';
import { rejectOfferAndRedispatch } from '../dispatch/dispatch.service.js';
import { AppError } from '../../utils/AppError.js';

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

export async function listOffersController(req, res, next) {
  try {
    const result = await listRiderOffers({
      riderId: req.validated.params.id,
      user: req.user,
    });

    return res.status(200).json(result);
  } catch (error) {
    return next(error);
  }
}

export async function acceptOfferController(req, res, next) {
  try {
    const result = await acceptRiderOffer({
      riderId: req.validated.params.id,
      offerId: req.validated.params.offerId,
      user: req.user,
    });

    return res.status(200).json(result);
  } catch (error) {
    return next(error);
  }
}

export async function rejectOfferController(req, res, next) {
  try {
    const riderId = req.validated.params.id;
    if (!req.user.riderId || req.user.riderId !== riderId) {
      throw new AppError('Riders can only reject their own offers', 403, 'FORBIDDEN');
    }

    const result = await rejectOfferAndRedispatch({
      offerId: req.validated.params.offerId,
      riderId,
    });

    return res.status(200).json(result);
  } catch (error) {
    return next(error);
  }
}
