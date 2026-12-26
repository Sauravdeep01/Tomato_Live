export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Real-time food order dispatch, rider location tracking, HMAC-verified payment webhooks, and deterministic rule-based support backend.',
  },
  servers: [{ url: 'http://localhost:3000', description: 'Local server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'array', items: { type: 'object' } },
            },
          },
        },
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          total: { type: 'number', example: 350 },
          currency: { type: 'string', example: 'INR' },
          paymentStatus: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'] },
          customerId: { type: 'string', format: 'uuid' },
          restaurantId: { type: 'string', format: 'uuid' },
          items: { type: 'array', items: { type: 'object' } },
          deliveryAddress: { type: 'string', nullable: true },
          deliveryLat: { type: 'number' },
          deliveryLng: { type: 'number' },
          statusHistory: { type: 'array', items: { type: 'object' } },
        },
      },
    },
  },
  tags: [
    { name: 'Health' },
    { name: 'Auth' },
    { name: 'Orders' },
    { name: 'Payments' },
    { name: 'Riders' },
    { name: 'Dispatch' },
    { name: 'Support' },
    { name: 'Evaluation' },
  ],
  paths: {
    '/api/health': {
      get: {
        tags: ['Health'],
        summary: 'API, PostgreSQL, and Redis health check',
        responses: {
          200: { description: 'PostgreSQL and Redis connected' },
          503: { description: 'One or more dependencies degraded' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register customer, restaurant, or rider (admin self-registration blocked)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'email', 'password', 'role'],
                properties: {
                  name: { type: 'string' },
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
                  phone: { type: 'string' },
                  restaurantName: { type: 'string' },
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  capacity: { type: 'integer', minimum: 1, maximum: 10 },
                  defaultLat: { type: 'number' },
                  defaultLng: { type: 'number' },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Created with user and JWT token' },
          400: { description: 'Validation error' },
          403: { description: 'Admin self-registration forbidden' },
          409: { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate and receive JWT access token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Authenticated' },
          401: { description: 'Invalid credentials' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Get authenticated user profile',
        security: [{ bearerAuth: [] }],
        responses: {
          200: { description: 'Current user' },
          401: { description: 'Missing or invalid JWT' },
        },
      },
    },
    '/api/auth/admin/users': {
      get: {
        tags: ['Auth'],
        summary: 'List users (admin only)',
        security: [{ bearerAuth: [] }],
        responses: {
          200: { description: 'Safe user projections (no password hashes)' },
          403: { description: 'Forbidden' },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create order (customer only, supports Idempotency-Key)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            in: 'header',
            name: 'Idempotency-Key',
            schema: { type: 'string' },
            required: false,
            description: 'Prevents duplicate orders on retries; replays return X-Idempotent-Replay: true',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurantId', 'items'],
                properties: {
                  restaurantId: { type: 'string', format: 'uuid' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['name', 'quantity', 'unitPrice'],
                      properties: {
                        name: { type: 'string' },
                        quantity: { type: 'integer', minimum: 1 },
                        unitPrice: { type: 'number', exclusiveMinimum: 0 },
                      },
                    },
                  },
                  deliveryAddress: { type: 'string' },
                  deliveryLat: { type: 'number' },
                  deliveryLng: { type: 'number' },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Order created (or replayed idempotently)' },
          400: { description: 'Validation error' },
          403: { description: 'Customer role required' },
          404: { description: 'Restaurant not found' },
          409: { description: 'Restaurant closed or Idempotency-Key payload mismatch' },
          429: { description: 'Rate limit exceeded' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details (owning customer/restaurant, assigned rider, or admin)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: { description: 'Order details including id, status, total, and statusHistory' },
          403: { description: 'Forbidden' },
          404: { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status (enforces state machine, payment guard, ownership, and outbox on READY)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Order transitioned' },
          403: { description: 'Forbidden for role/ownership' },
          409: { description: 'Invalid transition or payment required before acceptance' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Orders'],
        summary: 'Get live tracking snapshot, rider location (if fresh), and deterministic ETA',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: { description: 'Tracking snapshot' },
          403: { description: 'Forbidden' },
          404: { description: 'Order not found' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'HMAC-SHA256 verified payment webhook (raw body, idempotent by event ID)',
        parameters: [
          {
            in: 'header',
            name: 'X-Signature',
            required: true,
            schema: { type: 'string', example: 't=1735200000,v1=<hex_hmac_sha256>' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string', format: 'uuid' },
                      amount: { type: 'number', example: 100 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Processed (or duplicate acknowledged idempotently)' },
          400: { description: 'Invalid payload or mismatched amount' },
          401: { description: 'Missing, invalid, or stale signature' },
          404: { description: 'Order not found' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Update rider live location in Redis GEO and PostgreSQL history (own rider only)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', minimum: -90, maximum: 90 },
                  lng: { type: 'number', minimum: -180, maximum: 180 },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Location updated and broadcast to active order rooms' },
          400: { description: 'Invalid coordinates' },
          403: { description: 'Forbidden' },
          429: { description: 'Rate limit exceeded' },
          503: { description: 'Redis unavailable' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List active non-expired dispatch offers for rider (own rider only)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: {
            description: 'Offers list matching challenge format { offers: [{ offer_id, order_id, ... }] }',
          },
          403: { description: 'Forbidden' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Atomically accept a dispatch offer (row-locked, capacity-safe, idempotent)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          200: { description: 'Accepted (or idempotent replay)' },
          403: { description: 'Ownership error' },
          409: { description: 'Offer expired, already assigned, or capacity exceeded' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders'],
        summary: 'Reject a pending offer and re-dispatch to next eligible rider',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          200: { description: 'Rejected and redispatched (or skipped)' },
          403: { description: 'Ownership error' },
        },
      },
    },
    '/api/dispatch/batch': {
      post: {
        tags: ['Dispatch'],
        summary: 'Atomically assign 2 compatible READY orders to one rider (admin only)',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['riderId', 'orderIds'],
                properties: {
                  riderId: { type: 'string', format: 'uuid' },
                  orderIds: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'string', format: 'uuid' } },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Batch assigned with shared batch_id, route stops, and per-order ETAs' },
          409: { description: 'Incompatible orders, capacity exceeded, or already assigned' },
        },
      },
    },
    '/api/dispatch/surge': {
      get: {
        tags: ['Dispatch'],
        summary: 'Get current demand ratio and surge multiplier snapshot (admin only)',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Demand snapshot' } },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Deterministic rule-based customer support (no LLM/AI APIs)',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question'],
                properties: {
                  orderId: { type: 'string', format: 'uuid' },
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string', example: 'Why is my order late?' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Deterministic answer backed by real database and Redis data' },
          403: { description: 'Forbidden' },
          429: { description: 'Rate limit exceeded' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Create evaluation actors and JWTs (enabled only when ENABLE_EVAL_ENDPOINTS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['near'],
                properties: {
                  riders: { type: 'integer', example: 5 },
                  restaurants: { type: 'integer', example: 2 },
                  customers: { type: 'integer', example: 5 },
                  near: {
                    type: 'object',
                    required: ['lat', 'lng'],
                    properties: {
                      lat: { type: 'number', example: 28.6139 },
                      lng: { type: 'number', example: 77.209 },
                    },
                  },
                  rider_capacity: { type: 'integer', example: 2 },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Actors created with valid JWTs' },
          404: { description: 'Evaluation endpoints disabled' },
        },
      },
    },
  },
};
