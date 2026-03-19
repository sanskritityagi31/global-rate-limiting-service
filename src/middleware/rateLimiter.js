/**
 * rateLimiter middleware factory
 */

const { RedisTokenBucket } = require("../redis/redisTokenBucket");
const { RedisSlidingWindow } = require("../redis/redisSlidingWindow");

function extractIp(req) {
  // Trust X-Forwarded-For from k6 load tests and proxies
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) return forwarded.split(",")[0].trim();
  return req.headers["x-real-ip"] || req.socket?.remoteAddress || "unknown";
}

function defaultKeyExtractor(req) {
  return `ip:${extractIp(req)}`;
}

function rateLimiter(options = {}) {
  const {
    algorithm = "sliding",
    keyBy = defaultKeyExtractor,
    keyPrefix,
    onLimitReached = null,
    skipFailedRequests = false,
  } = options;

  let limiter;
  if (algorithm === "token") {
    limiter = new RedisTokenBucket({
      capacity: options.capacity || 60,
      refillRate: options.refillRate || 10,
      tokensPerRequest: options.tokensPerRequest || 1,
      ttlSeconds:
        Math.ceil((options.capacity || 60) / (options.refillRate || 10)) * 10,
      keyPrefix: keyPrefix || "rl:tb",
    });
  } else {
    limiter = new RedisSlidingWindow({
      windowMs: options.windowMs || 60_000,
      maxRequests: options.max || 100,
      ttlSeconds: Math.ceil((options.windowMs || 60_000) / 1000) * 2,
      keyPrefix: keyPrefix || "rl:sw",
    });
  }

  return async function rateLimiterMiddleware(req, res, next) {
    const key = keyBy(req);

    let result;
    try {
      result = await limiter.consume(key);
    } catch (err) {
      console.error("[RateLimiter] Redis error, failing open:", err.message);
      return next();
    }

    const limit =
      algorithm === "token" ? options.capacity || 60 : options.max || 100;

    res.setHeader("X-RateLimit-Limit", limit);
    res.setHeader("X-RateLimit-Remaining", result.remaining);
    if (result.resetAt) {
      res.setHeader("X-RateLimit-Reset", Math.ceil(result.resetAt / 1000));
    }

    if (!result.allowed) {
      res.setHeader("Retry-After", Math.ceil(result.retryAfter));

      if (typeof onLimitReached === "function") {
        return onLimitReached(req, res, {
          key,
          limit,
          retryAfter: result.retryAfter,
          algorithm,
        });
      }

      return res.status(429).json({
        error: "Too Many Requests",
        message: `Rate limit exceeded. Try again in ${Math.ceil(result.retryAfter)}s.`,
        retryAfter: Math.ceil(result.retryAfter),
      });
    }

    if (skipFailedRequests) {
      res.on("finish", () => {
        if (res.statusCode >= 400) limiter.reset(key).catch(() => {});
      });
    }

    next();
  };
}

module.exports = { rateLimiter, defaultKeyExtractor, extractIp };
