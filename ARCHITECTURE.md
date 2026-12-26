# Architecture

Tomato Live is structured as a **modular monolith** with a **separate background worker**. The API stays fast and never runs dispatch matching inside an HTTP request.

```mermaid
flowchart LR
    Client["Customers / Restaurants / Riders"]
    API["Express API + Socket.IO"]
    PG[("PostgreSQL 18\n(Orders, Users, Offers,\nAssignments, Outbox)")]
    Redis[("Redis\n(GEO Locations, BullMQ,\nRate Limits)")]
    Worker["Dispatch Worker\n(Outbox Relay + BullMQ)"]

    Client -->|REST & WebSocket| API
    API -->|Transactions & Locks| PG
    API -->|Locations & Rate Limits| Redis
    Worker -->|Claim Pending Events| PG
    Worker -->|Enqueue & Consume Jobs| Redis
    API -.->|Live Status & ETA| Client
```

## How the Main Pieces Work Together

### 1. Order Flow & Reliability
- Orders follow a strict state machine: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (with cancellation allowed before pickup).
- Every transition is written to `order_status_history` inside a database transaction.
- `POST /api/orders` supports an `Idempotency-Key` header backed by a unique constraint in `idempotency_keys`, so network retries never create duplicate orders.
- Order totals are always calculated on the server in integer minor units (paise/cents). Any `total` sent by the client is ignored.

### 2. Payment Verification
- `POST /api/payments/webhook` reads the **raw request body** before JSON parsing and checks `X-Signature: t=<timestamp>,v1=<hmac>` using HMAC-SHA256 and `crypto.timingSafeEqual`.
- Requests older or newer than ±5 minutes are rejected.
- Event IDs are stored with a unique constraint in `payment_events`, so duplicate webhook deliveries are safely ignored.
- Restaurants cannot accept an order until its payment status is `SUCCEEDED`.

### 3. Asynchronous Dispatch (Transactional Outbox + BullMQ)
- When an order becomes `READY`, the API writes an `order.ready` event to `outbox_events` in the **same PostgreSQL transaction** as the status update. That way, even if Redis is briefly down, the dispatch event is not lost.
- The separate worker (`npm run worker`) polls `outbox_events` using `FOR UPDATE SKIP LOCKED`, pushes a `dispatch-order` job into BullMQ, and marks the event published (with retry backoff if publishing fails).
- The worker finds nearby riders via Redis `GEOSEARCH`, verifies they are active, online, and under capacity in PostgreSQL, and creates a `PENDING` offer that expires after **30 seconds**.
- A delayed BullMQ job expires unanswered offers and immediately tries the next eligible rider. If no rider is available, dispatch retries with backoff.

### 4. Preventing Double Assignments & Overloading Riders
Instead of in-memory locks (which break across multiple servers), correctness is enforced directly in PostgreSQL:
- **Offer acceptance** locks the rider, offer, and order rows with `SELECT ... FOR UPDATE` inside a single transaction.
- A **partial unique index** on `order_assignments` (`WHERE status IN ('ASSIGNED', 'PICKED_UP')`) guarantees an order can never have two active riders.
- A **partial unique index** on `dispatch_offers` (`WHERE status = 'PENDING'`) ensures only one live offer exists per order at a time.
- A **`CHECK` constraint** (`0 <= active_load <= capacity`) guarantees a rider can never exceed their delivery limit.
- Repeated accept requests from the same rider return the existing assignment safely without bumping load twice.

### 5. Live Location, Tracking & ETA
- Riders push coordinates to Redis GEO (`riders:geo`) plus a metadata hash with an `updatedAt` timestamp and persist history to PostgreSQL.
- Any location older than **60 seconds** is treated as offline/stale and ignored for both dispatch and tracking — stale coordinates are never presented as live.
- Socket.IO rooms are scoped per order (`order:<orderId>`) and checked against user ownership before joining. Batched orders get separate rooms and separate ETAs.
- ETAs are calculated deterministically using Haversine distance and a configurable average speed (`ETA_AVG_SPEED_KMH`, default `25 km/h`). When live location is missing or stale after pickup, the API returns `null` rather than guessing.

### 6. Batching, Surge & Rate Limiting
- **Batching:** `POST /api/dispatch/batch` assigns two compatible `READY` orders (close pickups and close drops) to one rider in a single transaction, locking the rider and both orders sorted by ID to avoid deadlocks. If either check fails, nothing is assigned.
- **Surge-aware ranking:** When the ratio of unassigned `READY` orders to available riders climbs above `1.5`, a capped multiplier (`1.0–2.0`) shifts a portion of the ranking score from pure distance toward available capacity. It only reorders riders who already passed eligibility and capacity checks.
- **Rate limiting:** A single Redis Lua script (`INCR` + `PEXPIRE`) enforces per-route fixed-window limits across auth, order creation, location pings, and support. Evaluation endpoints are bypassed by default unless configured otherwise.

### 7. Rule-Based Support (No LLM)
- `POST /api/support/ask` matches user questions with simple deterministic rules and answers strictly from real PostgreSQL and Redis data (status, timeline, rider assignment, dispatch history, live location, and ETA).
- It classifies delay reasons like pending payment, slow restaurant prep, expired rider offers, no available riders, stale rider location, or delivery running past its ETA. When data is missing, it says so plainly.

### 8. Current Trade-Offs
- No server-side menu pricing catalog table yet (totals are computed from validated request items).
- Socket.IO uses the default single-node adapter (multiple API instances would need `@socket.io/redis-adapter`).
- The load simulation script benchmarks in-process dispatch, batching, and ETA math rather than full networked HTTP/DB load.
- Full production hardening would add metrics/tracing, automated secret rotation, and a dedicated always-on worker host.
