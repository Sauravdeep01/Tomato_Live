# Live Order Tracking & ETA Protocol

## REST Endpoint: `GET /api/orders/:id/track`

Returns the current authoritative tracking snapshot for a single order (including batched orders tracked independently).

- **Auth:** `Authorization: Bearer <JWT>`
- **Authorized Roles:** Owning `customer`, owning `restaurant`, assigned `rider`, or `admin`.
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHENTICATED` / `INVALID_TOKEN`, `403 FORBIDDEN`, `404 ORDER_NOT_FOUND`.

### Response (`200 OK`)

```json
{
  "order": {
    "id": "uuid",
    "status": "PICKED_UP",
    "payment_status": "SUCCEEDED",
    "total": 350,
    "currency": "INR",
    "restaurant": { "id": "uuid", "name": "Spice Villa", "lat": 28.6139, "lng": 77.209 },
    "delivery": { "address": "Connaught Place", "lat": 28.62, "lng": 77.21 },
    "ready_at": "2026-12-26T10:00:00.000Z",
    "picked_up_at": "2026-12-26T10:08:00.000Z",
    "delivered_at": null,
    "cancelled_at": null,
    "cancellation_reason": null,
    "updated_at": "2026-12-26T10:08:00.000Z"
  },
  "assignment": {
    "id": "uuid",
    "rider_id": "uuid",
    "batch_id": null,
    "status": "PICKED_UP",
    "assigned_at": "2026-12-26T10:02:00.000Z"
  },
  "rider_location": {
    "lat": 28.616,
    "lng": 77.2095,
    "updated_at": "2026-12-26T10:09:00.000Z",
    "online": true,
    "source": "redis"
  },
  "location_status": "online",
  "eta": {
    "minutes": 2,
    "estimated_delivery_at": "2026-12-26T10:11:00.000Z",
    "distance_km": 0.448,
    "speed_kmh": 25,
    "basis": "rider_to_customer"
  },
  "status_history": [
    {
      "from_status": null,
      "to_status": "PLACED",
      "changed_by_role": "customer",
      "reason": null,
      "created_at": "2026-12-26T09:50:00.000Z"
    }
  ]
}
```

### `location_status` Values
- `unassigned` — No active rider assignment yet (`rider_location: null`).
- `online` — Fresh location within the 60-second threshold (`source`: `redis` or `postgres_fallback`).
- `offline_or_stale` — Last location is missing or older than 60 seconds (`rider_location: null`).
- `unavailable` — Location backend unreachable and no fresh fallback (`rider_location: null`).
- `completed` — Order already delivered or cancelled (`rider_location: null`).

### Deterministic ETA Method
Uses great-circle Haversine distance and configurable urban average speed (`ETA_AVG_SPEED_KMH`, default `25 km/h`), rounded up to whole minutes (`max(1, ceil(distanceKm / speedKmh * 60))`).

| Order Status | `eta.basis` | Formula |
| :--- | :--- | :--- |
| `DELIVERED` | `delivered` | `0` minutes |
| `CANCELLED` | *(null)* | `null` |
| `PICKED_UP` (fresh rider location) | `rider_to_customer` | `travel(rider -> customer)` |
| `PICKED_UP` (no fresh rider location) | *(null)* | `null` (never fabricated) |
| `PLACED` / `ACCEPTED` / `READY` (assigned + fresh rider) | `rider_to_restaurant_to_customer` | `travel(rider -> restaurant -> customer) + remainingPrep` |
| `PLACED` / `ACCEPTED` / `READY` (no fresh rider) | `prep_and_restaurant_to_customer` | `travel(restaurant -> customer) + remainingPrep` |

---

## Socket.IO Protocol

- **URL:** `ws://localhost:3000` (default path `/socket.io`)
- **Authentication (required on handshake):**
  - `auth: { token: "<JWT>" }` **or** header `Authorization: Bearer <JWT>`.
  - Unauthenticated/invalid connections are rejected with `UNAUTHENTICATED` or `INVALID_TOKEN`.
- **Rooms:** `order:<orderId>` — each order (including orders sharing a `batch_id`) uses its own room and receives its own ETA.
- **Reconnection:** Socket.IO `connectionStateRecovery` is enabled (2 min window). Clients should also re-emit `order:subscribe` on `connect` to receive a fresh authoritative `tracking:snapshot`.

### Client → Server Events

| Event | Payload | Authorization | Ack Response |
| :--- | :--- | :--- | :--- |
| `order:subscribe` | `{ "orderId": "uuid" }` | Owning customer, owning restaurant, assigned rider, or admin | `{ ok: true, room, snapshot }` or `{ ok: false, error }` |
| `order:unsubscribe` | `{ "orderId": "uuid" }` | Any authenticated socket | `{ ok: true }` |
| `rider:location` | `{ "lat": 28.615, "lng": 77.21 }` | Authenticated `rider` only (uses token `riderId`) | `{ ok: true, location }` or `{ ok: false, error }` |

### Server → Client Events

| Event | Scope | Payload |
| :--- | :--- | :--- |
| `tracking:snapshot` | Subscribing socket | Same shape as `GET /api/orders/:id/track` |
| `tracking:status` | Room `order:<orderId>` | `{ order_id, status, payment_status?, assignment?, ready_at?, picked_up_at?, delivered_at?, cancelled_at?, updated_at }` |
| `tracking:location` | Room `order:<orderId>` | `{ order_id, rider_id, batch_id, lat, lng, updated_at, online, eta }` |
| `tracking:error` | Requesting socket | `{ code, message }` |
