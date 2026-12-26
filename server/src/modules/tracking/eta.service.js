import { env } from '../../config/env.js';
import { estimateTravelMinutes, haversineDistanceKm } from '../../utils/geo.js';

export function calculateOrderEta({
  orderStatus,
  restaurantLoc,
  deliveryLoc,
  riderLoc = null,
  estimatedPrepMinutes = null,
  createdAt = null,
  deliveredAt = null,
  speedKmh = env.etaAvgSpeedKmh,
  now = new Date(),
}) {
  if (orderStatus === 'CANCELLED') {
    return null;
  }

  if (orderStatus === 'DELIVERED') {
    return {
      minutes: 0,
      estimated_delivery_at: deliveredAt ? new Date(deliveredAt).toISOString() : null,
      distance_km: 0,
      speed_kmh: speedKmh,
      basis: 'delivered',
    };
  }

  const hasDelivery =
    deliveryLoc && Number.isFinite(deliveryLoc.lat) && Number.isFinite(deliveryLoc.lng);
  const hasRestaurant =
    restaurantLoc && Number.isFinite(restaurantLoc.lat) && Number.isFinite(restaurantLoc.lng);
  const hasRider = riderLoc && Number.isFinite(riderLoc.lat) && Number.isFinite(riderLoc.lng);

  if (!hasDelivery) {
    return null;
  }

  if (orderStatus === 'PICKED_UP') {
    if (!hasRider) {
      return null;
    }

    const distanceKm = haversineDistanceKm(riderLoc, deliveryLoc);
    const minutes = estimateTravelMinutes(distanceKm, speedKmh);
    return {
      minutes,
      estimated_delivery_at: new Date(now.getTime() + minutes * 60_000).toISOString(),
      distance_km: Number(distanceKm.toFixed(3)),
      speed_kmh: speedKmh,
      basis: 'rider_to_customer',
    };
  }

  if (!hasRestaurant) {
    return null;
  }

  let remainingPrepMinutes = 0;
  if (orderStatus !== 'READY' && estimatedPrepMinutes && estimatedPrepMinutes > 0) {
    const elapsedMinutes = createdAt ? Math.max(0, (now.getTime() - new Date(createdAt).getTime()) / 60_000) : 0;
    remainingPrepMinutes = Math.max(0, Math.ceil(estimatedPrepMinutes - elapsedMinutes));
  }

  if (hasRider) {
    const toRestaurantKm = haversineDistanceKm(riderLoc, restaurantLoc);
    const toCustomerKm = haversineDistanceKm(restaurantLoc, deliveryLoc);
    const totalDistanceKm = toRestaurantKm + toCustomerKm;
    const travelMinutes = estimateTravelMinutes(totalDistanceKm, speedKmh);
    const minutes = travelMinutes + remainingPrepMinutes;

    return {
      minutes,
      estimated_delivery_at: new Date(now.getTime() + minutes * 60_000).toISOString(),
      distance_km: Number(totalDistanceKm.toFixed(3)),
      speed_kmh: speedKmh,
      basis: 'rider_to_restaurant_to_customer',
    };
  }

  const restaurantToCustomerKm = haversineDistanceKm(restaurantLoc, deliveryLoc);
  const travelMinutes = estimateTravelMinutes(restaurantToCustomerKm, speedKmh);
  const minutes = travelMinutes + remainingPrepMinutes;

  return {
    minutes,
    estimated_delivery_at: new Date(now.getTime() + minutes * 60_000).toISOString(),
    distance_km: Number(restaurantToCustomerKm.toFixed(3)),
    speed_kmh: speedKmh,
    basis: 'prep_and_restaurant_to_customer',
  };
}
