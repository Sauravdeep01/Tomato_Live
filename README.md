# Tomato Live

A food ordering and real-time delivery tracking backend built with Node.js, Express, PostgreSQL, Redis, BullMQ, and Socket.IO.

When a restaurant marks an order `READY`, a background worker finds the nearest available rider using Redis GEO, sends a 30-second offer, and handles retries if it expires or gets rejected. Customers can follow status updates and live rider ETA over WebSockets.

- **Live API:** https://tomato-live-api-ebur.onrender.com
- **Health Check:** https://tomato-live-api-ebur.onrender.com/api/health
- **Swagger Docs:** https://tomato-live-api-ebur.onrender.com/docs
- **Architecture:** [ARCHITECTURE.md](ARCHITECTURE.md)
- **Tracking & Socket.IO Protocol:** [docs/TRACKING_PROTOCOL.md](docs/TRACKING_PROTOCOL.md)

*(Free Render instances sleep after ~15 minutes of inactivity, so the first request can take 30–50 seconds to wake up.)*

---

## Tech Stack

- **Backend:** Node.js (ESM), Express 5
- **Database:** PostgreSQL 18 with Prisma ORM 7
- **Cache, GEO & Queue:** Redis + BullMQ
- **Real-time:** Socket.IO
- **Auth & Validation:** JWT, bcrypt, Zod
- **Docs & Testing:** Swagger/OpenAPI, Jest, Supertest

---

## What's Inside

- Role-based auth (`customer`, `restaurant`, `rider`, `admin`) with JWT and bcrypt
- Order lifecycle (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`) with `Idempotency-Key` support and server-side total calculation
- HMAC-SHA256 payment webhook verified on the raw request body with timestamp checks and duplicate protection
- Redis GEO rider location tracking (riders with no update for 60s are treated as offline)
- Async dispatch worker using a transactional outbox + BullMQ (30s offer expiry, retry on reject/timeout)
- Row-locked offer acceptance so an order is never assigned twice and rider capacity is never exceeded
- Atomic two-order batching, surge-aware rider ranking, and Redis-backed route rate limiting
- Rule-based customer support (`POST /api/support/ask`) using real DB/Redis data — no LLM or external AI APIs
- Live Socket.IO order tracking with deterministic ETA updates

---

## Run Locally (Windows PowerShell)

### 1. Install dependencies
```powershell
cd server
npm install
```

### 2. Configure environment
```powershell
Copy-Item .env.example .env
```
Update `DATABASE_URL` with your local PostgreSQL 18 password and set a random `JWT_SECRET`. Make sure Redis is running on `localhost:6379` (WSL2, Memurai, cloud Redis, or an existing local Redis container).

### 3. Run database migrations
```powershell
npm run prisma:generate
npm run prisma:migrate:deploy
```

### 4. Start the API and worker
Open two terminals inside `server/`:

```powershell
# Terminal 1 — API + Socket.IO (docs at http://localhost:3000/docs)
npm start

# Terminal 2 — Background dispatch worker
npm run worker
```

Check `http://localhost:3000/api/health` — both `database` and `redis` should show `"connected"`.

---

## Key Endpoints

Full interactive request/response schemas are available at `/docs`.

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Check API, PostgreSQL, and Redis status |
| `POST` | `/api/auth/register` | Register a customer, restaurant, or rider |
| `POST` | `/api/auth/login` | Log in and get a JWT token |
| `GET` | `/api/auth/me` | View the logged-in user's profile |
| `POST` | `/api/orders` | Create an order (supports `Idempotency-Key`) |
| `GET` | `/api/orders/:id` | Get order details and status history |
| `POST` | `/api/orders/:id/status` | Move an order to its next valid state |
| `GET` | `/api/orders/:id/track` | Get tracking snapshot, rider location, and ETA |
| `POST` | `/api/payments/webhook` | Signed payment webhook (`X-Signature`) |
| `POST` | `/api/riders/:id/location` | Push rider coordinates into Redis GEO |
| `GET` | `/api/riders/:id/offers` | List active offers for a rider |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Accept an offer atomically |
| `POST` | `/api/riders/:id/offers/:offerId/reject` | Reject an offer and re-dispatch |
| `POST` | `/api/dispatch/batch` | Atomically batch two compatible orders (admin) |
| `GET` | `/api/dispatch/surge` | View demand ratio and surge multiplier (admin) |
| `POST` | `/api/support/ask` | Deterministic rule-based order help |
| `POST` | `/api/eval/actors` | Create test actors & JWTs (`ENABLE_EVAL_ENDPOINTS=true`) |

---

## Testing

Inside `server/`:

```powershell
# Run Jest + Supertest integration tests
npm test

# Include the live Redis GEO round-trip test
$env:RUN_LIVE_REDIS_TESTS="true"; npm test

# Run the 200-order / 100-rider in-process simulation
npm run simulate
```

---

## Notes

- There is no `menu_items` catalog table yet, so order totals are calculated on the server from the validated item prices and quantities (any client-sent `total` is ignored).
- Socket.IO runs on a single instance adapter for now; horizontal scaling would need `@socket.io/redis-adapter`.
- Never commit `server/.env` — only `server/.env.example` belongs in Git.
