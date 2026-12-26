const EARTH_RADIUS_KM = 6371;

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

export function haversineDistanceKm(a, b) {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function haversineDistanceMeters(a, b) {
  return Math.round(haversineDistanceKm(a, b) * 1000);
}

export function estimateTravelMinutes(distanceKm, speedKmh = 25) {
  const safeSpeed = speedKmh > 0 ? speedKmh : 25;
  return Math.max(1, Math.ceil((distanceKm / safeSpeed) * 60));
}
