# Tomato Live

Real-time food order dispatch, rider location tracking, HMAC-verified payment webhooks, and deterministic rule-based customer support backend.

Built as a **modular monolith** (Node.js + Express 5 + PostgreSQL 18 + Prisma 7 + Redis GEO + Socket.IO) with a **separately runnable BullMQ background worker** using the transactional outbox pattern.

> **No LLM / AI APIs:** Customer support (`POST /api/support/ask`) uses purely deterministic rule-based logic over real PostgreSQL and Redis state. No statuses, locations, ETAs, or delay reasons are fabricated.

---

## Architecture Overview

```text
TomatoLive/
├── .gitignore
├── README.md
├── docs/
│   └── TRACKING_PROTOCOL.md        # REST tracking & Socket.IO event contract
└── server/
    ├── .env.example                # Placeholder environment template
    ├── jest.config.js              # Jest ESM configuration
    ├── package.json
    ├── prisma.config.js            # Prisma 7 datasource/schema configuration
    ├── prisma/
    │   ├── schema.prisma           # 13 models, 7 enums
    │   └── migrations/
    │       ├── migration_lock.toml
    │       └── 20261226000000_init/migration.sql  # Tables + CHECKs + partial unique indexes
    ├── scripts/
    │   └── loadSimulation.js       # 200-order / 100-rider local simulation
    ├── tests/
    │   └── tomato-live.test.js     # Jest + Supertest integration suite
    └── src/
        ├── app.js                  # Express app, raw webhook mount, Swagger /docs, routers
        ├── server.js               # HTTP server, Socket.IO attach, graceful shutdown
        ├── config/                 # env.js, prisma.js, redis.js
        ├── docs/openapi.js         # OpenAPI 3.0 specification
        ├── middleware/             # auth, validate, rateLimit, routeLimiters, errorHandler, notFound
        ├── queues/dispatch.queue.js
        ├── workers/                # outboxRelay.js, dispatch.worker.js
        ├── sockets/tracking.socket.js
        ├── utils/                  # AppError, logger (secret-redacting), jwt, geo
        └── modules/
            ├── health/
            ├── auth/
            ├── orders/
            ├── payments/
            ├── riders/
            ├── dispatch/           # dispatch, offer, batching, surge services
            ├── tracking/           # eta & tracking snapshot services
            ├── support/            # deterministic rule-based support
            └── evaluation/         # env-gated POST /api/eval/actors
```

---

## Prerequisites (Windows)

- **Node.js** `>= 20` (tested on `v22.16.0`) and **npm**
- **PostgreSQL 18** running locally on `localhost:5432` with database `tomato_live`
- **Redis** running on `localhost:6379` (via WSL2 Redis, Memurai, managed Redis, or an existing local Redis container)

---

## Local Installation & Setup (Windows PowerShell)

### 1. Install Dependencies
```powershell
cd server
npm install
```

### 2. Configure Environment Variables
```powershell
Copy-Item .env.example .env
```
Edit `server/.env` and set:
- `DATABASE_URL`: replace `CHANGE_ME` with your local `postgres` password (URL-encode special characters like `@` → `%40`).
- `JWT_SECRET`: a strong random string (at least 16 characters; e.g., generated via `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
- `PAYMENT_WEBHOOK_SECRET`: `whsec_aiopen_r2_test` for challenge evaluation (use a unique strong secret in production).
- `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` (if your Redis requires auth).
- `ENABLE_EVAL_ENDPOINTS`: `false` by default (`true` only for evaluation).

### 3. Database Migration & Prisma Client Generation
Ensure PostgreSQL 18 is running and database `tomato_live` exists (`CREATE DATABASE tomato_live;`), then:
```powershell
npm run prisma:generate
npm run prisma:migrate:deploy
npm run prisma:migrate:status
```
This creates all 13 tables, 7 enums, 2 partial unique indexes (`order_assignments_one_active_per_order_idx`, `dispatch_offers_one_pending_per_order_idx`), and 14 `CHECK` constraints (including `0 <= active_load <= capacity`).

### 4. Redis Setup & Startup
Start a Redis server listening on `localhost:6379`. Verify connectivity:
- If using **WSL2** (`sudo apt install redis-server && sudo service redis-server start`): `wsl redis-cli ping` → `PONG`.
- If using **Memurai / local Redis**: `redis-cli ping` → `PONG`.
- If using a **managed/cloud Redis**: set `REDIS_HOST`, `REDIS_PORT`, and `REDIS_PASSWORD` in `server/.env`.
- *(Note: If you already run a local Redis container named `tomato-redis`, start it with `docker start tomato-redis` and check with `docker exec tomato-redis redis-cli ping`.)*

### 5. Run API Server & Background Worker
Open **two** PowerShell terminals inside `server/`:

**Terminal 1 — API + Socket.IO Server:**
```powershell
npm start
```
**Terminal 2 — BullMQ Dispatch Worker + Outbox Relay:**
```powershell
npm run worker
```

Verify health:
```powershell
Invoke-RestMethod http://localhost:3000/api/health
```
Expected: HTTP `200` with `database.status: "connected"` and `redis.status: "connected"`.

Open interactive **Swagger / OpenAPI docs** at:
- UI: `http://localhost:3000/docs`
- Raw spec: `http://localhost:3000/docs.json`

---

## Authentication & RBAC

- Passwords hashed with `bcrypt` (`BCRYPT_ROUNDS`, default `10`).
- JWT access tokens signed with `JWT_SECRET` (`JWT_EXPIRES_IN`, default `24h`) containing `{ sub, role }`.
- Protected routes require `Authorization: Bearer <JWT>`.
- Supported roles: `customer`, `restaurant`, `rider`, `admin`.
- Public `POST /api/auth/register` supports `customer`, `restaurant`, and `rider`; self-registration as `admin` returns `403 FORBIDDEN`.
- Password hashes are never selected into responses or logs. Logger redacts keys matching passwords, secrets, tokens, authorization headers, cookies, signatures, and DB connection strings.

---

## API Endpoints

Full interactive schemas live at **`/docs`**.

| Module | Method & Path | Auth / Role | Purpose |
| :--- | :--- | :--- | :--- |
| Health | `GET /api/health` | Public | Verifies PostgreSQL & Redis connectivity (`200` / `503`) |
| Docs | `GET /docs`, `GET /docs.json` | Public | Swagger UI and OpenAPI 3.0 JSON |
| Auth | `POST /api/auth/register` | Public | Register customer / restaurant / rider |
| Auth | `POST /api/auth/login` | Public | Authenticate and receive JWT |
| Auth | `GET /api/auth/me` | Authenticated | Current user profile & role ID |
| Auth | `GET /api/auth/admin/users` | `admin` | Safe user list (no password hashes) |
| Orders | `POST /api/orders` | `customer` | Create order (backend total, `Idempotency-Key` support) |
| Orders | `GET /api/orders/:id` | Owner / assigned rider / `admin` | Order details (`id`, `status`, `total`, `statusHistory`) |
| Orders | `POST /api/orders/:id/status` | Role-scoped per transition | Validated state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancellation rules) |
| Tracking | `GET /api/orders/:id/track` | Owner / assigned rider / `admin` | Live snapshot, rider location (if fresh), deterministic ETA |
| Payments | `POST /api/payments/webhook` | HMAC-SHA256 `X-Signature` | Raw-body verified, `±300s` tolerance, idempotent by `event.id` |
| Riders | `POST /api/riders/:id/location` | Own `rider` | Update Redis GEO + PostgreSQL history, broadcast ETA |
| Riders | `GET /api/riders/:id/offers` | Own `rider` | Active non-expired offers (`{ offers: [{ offer_id, order_id, ... }] }`) |
| Riders | `POST /api/riders/:id/offers/:offerId/accept` | Own `rider` | Row-locked atomic accept, capacity check, idempotent replay |
| Riders | `POST /api/riders/:id/offers/:offerId/reject` | Own `rider` | Reject offer and re-dispatch to next rider |
| Dispatch | `POST /api/dispatch/batch` | `admin` | Atomic 2-order compatible batch assignment |
| Dispatch | `GET /api/dispatch/surge` | `admin` | Live demand ratio & surge multiplier snapshot |
| Support | `POST /api/support/ask` | Owner / assigned rider / `admin` | Deterministic rule-based support (no LLM) |
| Eval | `POST /api/eval/actors` | `ENABLE_EVAL_ENDPOINTS=true` | Create actors + JWTs + Redis locations |

### Payment Webhook Contract (`POST /api/payments/webhook`)
- Header: `X-Signature: t=<unix_timestamp>,v1=<hex_hmac_sha256>`
- HMAC input: `<t>.<exact_raw_request_body>`
- Secret: `PAYMENT_WEBHOOK_SECRET` (verified with `crypto.timingSafeEqual`)
- Mounted with `express.raw({ type: '*/*' })` **before** `express.json()` so raw bytes are verified prior to JSON parsing.
- Timestamp tolerance: `±300` seconds (`PAYMENT_WEBHOOK_TOLERANCE_SECONDS`).
- Rejects amount mismatches (`400 PAYMENT_AMOUNT_MISMATCH`) and processes duplicate `id` deliveries idempotently (`200 { duplicate: true }`).
- `PLACED → ACCEPTED` is blocked (`409 PAYMENT_REQUIRED`) until payment succeeds.

---

## Socket.IO Live Tracking & ETA

See [docs/TRACKING_PROTOCOL.md](docs/TRACKING_PROTOCOL.md) for the complete protocol.

- **Auth:** JWT in `handshake.auth.token` or `Authorization: Bearer <token>`.
- **Rooms:** `order:<orderId>` (ownership verified before join; batched orders tracked in separate rooms with separate ETAs).
- **Events:**
  - Client → Server: `order:subscribe`, `order:unsubscribe`, `rider:location`
  - Server → Client: `tracking:snapshot`, `tracking:status`, `tracking:location`, `tracking:error`
- **Reconnection:** 2-minute `connectionStateRecovery` plus fresh snapshot replay on re-subscribe.
- **ETA:** Great-circle Haversine distance at `ETA_AVG_SPEED_KMH` (`25 km/h`). Returns `null` when unavailable (e.g., `CANCELLED`, or `PICKED_UP` with stale/missing rider location).

---

## Dispatch Architecture

1. Transitioning an order to `READY` writes an `outbox_events` row (`order.ready`, `PENDING`) inside the **same PostgreSQL transaction**. Zero dispatch logic or Redis calls run inside the HTTP handler.
2. The separate worker process (`npm run worker`) polls `outbox_events` using **`FOR UPDATE SKIP LOCKED`**, enqueues `dispatch-order` jobs into BullMQ (`order-dispatch` queue), and marks events `PUBLISHED` (with exponential backoff on errors).
3. BullMQ job IDs use hyphenated deterministic IDs (`dispatch-<orderId>-a<attempt>...`, `expire-offer-<offerId>`) to suppress duplicates.
4. Dispatch finds nearby fresh riders (`updatedAt` within 60s) via Redis `GEOSEARCH`, cross-checks PostgreSQL (`isActive`, `status = AVAILABLE`, `active_load < capacity`, `last_location_at`), ranks candidates, creates a `30s` `PENDING` offer (protected by partial unique index `dispatch_offers_one_pending_per_order_idx`), and schedules a delayed `expire-offer` job.
5. On rejection or 30s expiry, the worker excludes prior riders and dispatches to the next eligible rider; if none exist, retries with backoff up to `DISPATCH_MAX_RETRIES`.
6. Offer acceptance locks `riders`, `dispatch_offers`, and `orders` with PostgreSQL `SELECT ... FOR UPDATE`, enforces capacity, guarantees single active assignment per order (partial unique index + row lock), and replays repeated accepts idempotently.

---

## Bonus Features

### A. Atomic 2-Order Batching (`POST /api/dispatch/batch`)
- Max **2** compatible `READY`, paid, unassigned orders per batch.
- Compatibility defaults: pickup distance `≤ 1.5 km` (`BATCH_MAX_PICKUP_DISTANCE_KM`), drop distance `≤ 3.0 km` (`BATCH_MAX_DROP_DISTANCE_KM`).
- Deadlock-safe locking: rider row locked first, then both orders sorted by UUID (`FOR UPDATE`). Any failure rolls back the entire transaction (**no partial assignments**).
- Stores a shared `batch_id` on 2 individual `order_assignments` rows and computes route stops + per-order ETAs.

### B. Surge-Aware Assignment (`GET /api/dispatch/surge`)
- `demandRatio = readyBacklog / max(availableRiders, 1)`
- `surgeMultiplier = demandRatio <= 1.5 ? 1.0 : min(2.0, 1.0 + 0.25 * (demandRatio - 1.5))`
- `distanceScore = 1 / (1 + distanceMeters / 1000)`
- `availabilityScore = availableSlots / capacity`, `workloadPenalty = activeLoad / capacity`
- `surgeWeight = min(0.35, 0.15 * surgeMultiplier)`, `distanceWeight = 1 - surgeWeight`
- `rankingScore = distanceWeight * distanceScore + surgeWeight * (availabilityScore - 0.5 * workloadPenalty)`
- Runs strictly **after** eligibility & capacity filtering — never overrides them.

### C. Redis-Backed Rate Limiting
- Single atomic Lua-script (`INCR` + `PEXPIRE`) fixed-window store.
- Configurable per-route limits (`RATE_LIMIT_WINDOW_MS`, default `60000ms`):
  - General `/api`: `RATE_LIMIT_MAX` (`120`)
  - Auth (`register`/`login`): `AUTH_RATE_LIMIT_MAX` (`20`)
  - `POST /api/orders`: `ORDER_CREATE_RATE_LIMIT_MAX` (`30`)
  - `POST /api/riders/:id/location`: `LOCATION_RATE_LIMIT_MAX` (`120`)
  - `POST /api/support/ask`: `SUPPORT_RATE_LIMIT_MAX` (`30`)
  - `/api/eval/*`: skipped by default (`EVAL_RATE_LIMIT_ENABLED=false`)
- Returns HTTP `429 RATE_LIMIT_EXCEEDED` with `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset` headers.

---

## Testing & Load Simulation

Run inside `server/`:

```powershell
# Run Jest + Supertest integration suite (with PostgreSQL)
npm test

# Include live Redis GEO round-trip test (requires Redis running on localhost:6379)
$env:RUN_LIVE_REDIS_TESTS="true"
npm test

# Run 200-order / 100-rider simulation
npm run simulate
```

---

## Honest Limitations & Production Notes

This project satisfies the core backend challenge requirements and bonus features locally, but the following should be addressed before claiming full production readiness:

- **Menu/pricing catalog:** Because no `menu_items` table is defined, `POST /api/orders` validates item prices and quantities and computes the total on the backend in integer minor units (ignoring client `total`), rather than looking up prices from a server-side catalog.
- **Load simulation scope:** `npm run simulate` benchmarks in-process dispatch ranking, batch compatibility, capacity enforcement, and ETA calculation (200 orders / 100 riders in ~25ms). It does not yet simulate 50,000 live HTTP/PostgreSQL/Redis requests per day under network latency.
- **Multi-instance Socket.IO:** Socket.IO currently uses the default single-node adapter. Scaling horizontally across multiple API instances would require adding `@socket.io/redis-adapter`.
- **Observability & hardening:** Structured JSON logs and secret redaction are included, but metrics/tracing (Prometheus/OpenTelemetry), automated secret rotation, HTTPS termination, and strict CORS allowlisting should be added before production deployment.
- **Dev dependency advisories:** `npm audit` flags advisories inside dev/tooling dependency trees (`prisma` / `jest` / `glob`); review before upgrading major versions.
