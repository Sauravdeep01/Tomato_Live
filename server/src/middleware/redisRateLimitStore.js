const INCREMENT_WITH_EXPIRY_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("PTTL", KEYS[1])
return { current, ttl }
`;

export function createRedisRateLimitStore(redisClient) {
  return {
    isReady() {
      return redisClient.status === 'ready';
    },
    async increment(key, windowMs) {
      const [count, ttlMs] = await redisClient.eval(
        INCREMENT_WITH_EXPIRY_LUA,
        1,
        key,
        String(windowMs),
      );

      const safeTtl = Number(ttlMs) > 0 ? Number(ttlMs) : windowMs;
      return {
        count: Number(count),
        resetAt: Date.now() + safeTtl,
      };
    },
  };
}
