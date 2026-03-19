const { getRedisClient } = require("./redisClient");

const LUA_SLIDING_WINDOW = `
local key        = KEYS[1]
local windowMs   = tonumber(ARGV[1])
local maxReqs    = tonumber(ARGV[2])
local ttl        = tonumber(ARGV[3])
local now        = tonumber(ARGV[4])

local data = redis.call('HMGET', key, 'prevCount', 'currCount', 'windowStart')
local prevCount   = tonumber(data[1]) or 0
local currCount   = tonumber(data[2]) or 0
local windowStart = tonumber(data[3]) or now
local elapsed = now - windowStart

if elapsed >= 2 * windowMs then
  prevCount   = 0
  currCount   = 0
  windowStart = now
  elapsed     = 0
elseif elapsed >= windowMs then
  prevCount   = currCount
  currCount   = 0
  windowStart = windowStart + windowMs
  elapsed     = now - windowStart
end

local fraction  = elapsed / windowMs
local estimated = prevCount * (1 - fraction) + currCount

local allowed      = 0
local retryAfterMs = 0
local remaining    = 0

if estimated < maxReqs then
  currCount = currCount + 1
  allowed   = 1
  remaining = math.max(0, math.floor(maxReqs - estimated - 1))
else
  local fNeeded = 0
  if prevCount > 0 then
    fNeeded = 1 - (maxReqs - currCount) / prevCount
  else
    fNeeded = 1
  end
  local waitMs = math.max(0, fNeeded * windowMs - elapsed)
  retryAfterMs = math.ceil(waitMs)
end

redis.call('HMSET', key, 'prevCount', prevCount, 'currCount', currCount, 'windowStart', windowStart)
redis.call('PEXPIRE', key, ttl * 1000)
return { allowed, remaining, retryAfterMs, math.floor(windowStart + windowMs) }
`;

function getClient(key) {
  if (global.__redisPool) return global.__redisPool.getClient(key);
  return getRedisClient();
}

class RedisSlidingWindow {
  constructor({
    windowMs,
    maxRequests,
    ttlSeconds = 3600,
    keyPrefix = "rl:sw",
  }) {
    if (windowMs <= 0) throw new Error("windowMs must be > 0");
    if (maxRequests <= 0) throw new Error("maxRequests must be > 0");
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.ttlSeconds = ttlSeconds;
    this.keyPrefix = keyPrefix;
    this._shaCache = new Map();
  }

  async _loadScript(client) {
    if (this._shaCache.has(client)) return this._shaCache.get(client);
    const sha = await client.script("LOAD", LUA_SLIDING_WINDOW);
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

    const [allowed, remaining, retryAfterMs, resetAt] = await client.evalsha(
      sha,
      1,
      key,
      this.windowMs,
      this.maxRequests,
      this.ttlSeconds,
      now,
    );

    return {
      allowed: allowed === 1,
      remaining: Number(remaining),
      retryAfter: Number(retryAfterMs) / 1000,
      resetAt: Number(resetAt),
    };
  }

  async reset(identifier) {
    const key = this._buildKey(identifier);
    await getClient(key).del(key);
  }
}

module.exports = { RedisSlidingWindow };
