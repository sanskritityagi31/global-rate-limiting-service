const { getRedisClient } = require("./redisClient");

const LUA_TOKEN_BUCKET = `
local key            = KEYS[1]
local capacity       = tonumber(ARGV[1])
local refillRate     = tonumber(ARGV[2])
local tokensPerReq   = tonumber(ARGV[3])
local ttl            = tonumber(ARGV[4])
local now            = tonumber(ARGV[5])

local data = redis.call('HMGET', key, 'tokens', 'lastRefillTime')
local tokens        = tonumber(data[1]) or capacity
local lastRefill    = tonumber(data[2]) or now
local elapsedSec    = (now - lastRefill) / 1000
local tokensToAdd   = elapsedSec * refillRate
tokens = math.min(capacity, tokens + tokensToAdd)

local allowed = 0
local retryAfterMs = 0

if tokens >= tokensPerReq then
  tokens  = tokens - tokensPerReq
  allowed = 1
else
  local deficit  = tokensPerReq - tokens
  retryAfterMs   = math.ceil((deficit / refillRate) * 1000)
end

redis.call('HMSET', key, 'tokens', tokens, 'lastRefillTime', now)
redis.call('EXPIRE', key, ttl)
return { allowed, math.floor(tokens), retryAfterMs }
`;

// Returns the right Redis client for a given key:
// - If a ShardedRedisPool is available (Docker / prod), route via consistent hashing
// - Otherwise fall back to the single redisClient (local dev)
function getClient(key) {
  if (global.__redisPool) return global.__redisPool.getClient(key);
  return getRedisClient();
}

class RedisTokenBucket {
  constructor({
    capacity,
    refillRate,
    tokensPerRequest = 1,
    ttlSeconds = 3600,
    keyPrefix = "rl:tb",
  }) {
    if (capacity <= 0) throw new Error("capacity must be > 0");
    if (refillRate <= 0) throw new Error("refillRate must be > 0");
    this.capacity = capacity;
    this.refillRate = refillRate;
    this.tokensPerRequest = tokensPerRequest;
    this.ttlSeconds = ttlSeconds;
    this.keyPrefix = keyPrefix;
    this._shaCache = new Map(); // one SHA per client instance
  }

  async _loadScript(client) {
    if (this._shaCache.has(client)) return this._shaCache.get(client);
    const sha = await client.script("LOAD", LUA_TOKEN_BUCKET);
    this._shaCache.set(client, sha);
    return sha;
  }

  _buildKey(identifier) {
    return `${this.keyPrefix}:${identifier}`;
  }

  async consume(identifier) {
    const key = this._buildKey(identifier);
    const client = getClient(key);
    const sha = await this._loadScript(client);
    const now = Date.now();

    const [allowed, remaining, retryAfterMs] = await client.evalsha(
      sha,
      1,
      key,
      this.capacity,
      this.refillRate,
      this.tokensPerRequest,
      this.ttlSeconds,
      now,
    );

    return {
      allowed: allowed === 1,
      remaining: Number(remaining),
      retryAfter: Number(retryAfterMs) / 1000,
    };
  }

  async reset(identifier) {
    const key = this._buildKey(identifier);
    await getClient(key).del(key);
  }
}

module.exports = { RedisTokenBucket };
