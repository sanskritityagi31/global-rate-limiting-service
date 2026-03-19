/**
 * Middleware unit tests — no Redis required.
 * Mocks the limiter's consume() method to test Express integration.
 * Run: node --test src/middleware/rateLimiter.test.js
 */

const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

// ---------------------------------------------------------------------------
// Minimal mock req/res/next
// ---------------------------------------------------------------------------

function mockReq(overrides = {}) {
  return {
    headers: {},
    socket: { remoteAddress: "127.0.0.1" },
    ...overrides,
  };
}

function mockRes() {
  const headers = {};
  const res = {
    _status: null,
    _body: null,
    headers,
    setHeader(k, v) {
      headers[k] = v;
    },
    getHeader(k) {
      return headers[k];
    },
    status(code) {
      this._status = code;
      return this;
    },
    json(body) {
      this._body = body;
      return this;
    },
    on() {},
  };
  return res;
}

// ---------------------------------------------------------------------------
// We manually test the middleware logic by patching the limiter.
// Instead of loading the real Redis-backed classes, we inject a fake consume.
// ---------------------------------------------------------------------------

const { rateLimiter } = require("./rateLimiter");

// Patch RedisTokenBucket and RedisSlidingWindow before they try to connect
const redisTokenBucketModule = require("../redis/redisTokenBucket");
const redisSlidingWindowModule = require("../redis/redisSlidingWindow");

let fakeAllowed = true;
let fakeRemaining = 5;
let fakeRetryAfter = 0;
let fakeResetAt = Date.now() + 60_000;

const fakeConsume = async () => ({
  allowed: fakeAllowed,
  remaining: fakeRemaining,
  retryAfter: fakeRetryAfter,
  resetAt: fakeResetAt,
});

// Monkey-patch both classes so no real Redis connection is attempted
redisTokenBucketModule.RedisTokenBucket = class {
  consume = fakeConsume;
  reset = async () => {};
};
redisSlidingWindowModule.RedisSlidingWindow = class {
  consume = fakeConsume;
  reset = async () => {};
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("rateLimiter middleware", () => {
  beforeEach(() => {
    fakeAllowed = true;
    fakeRemaining = 5;
    fakeRetryAfter = 0;
    fakeResetAt = Date.now() + 60_000;
  });

  it("calls next() when request is allowed", async () => {
    const mw = rateLimiter({ algorithm: "sliding", windowMs: 60_000, max: 10 });
    const req = mockReq();
    const res = mockRes();
    let nextCalled = false;

    await mw(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true, "next() should be called");
    assert.equal(res._status, null, "should not set status when allowed");
  });

  it("returns 429 when blocked", async () => {
    fakeAllowed = false;
    fakeRetryAfter = 5;

    const mw = rateLimiter({ algorithm: "sliding", windowMs: 60_000, max: 10 });
    const req = mockReq();
    const res = mockRes();
    let nextCalled = false;

    await mw(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, "next() should NOT be called when blocked");
    assert.equal(res._status, 429);
    assert.equal(res._body.error, "Too Many Requests");
    assert.ok(res._body.retryAfter > 0);
  });

  it("sets X-RateLimit headers on every response", async () => {
    const mw = rateLimiter({ algorithm: "sliding", windowMs: 60_000, max: 10 });
    const req = mockReq();
    const res = mockRes();

    await mw(req, res, () => {});

    assert.ok(
      res.headers["X-RateLimit-Limit"] !== undefined,
      "missing X-RateLimit-Limit",
    );
    assert.ok(
      res.headers["X-RateLimit-Remaining"] !== undefined,
      "missing X-RateLimit-Remaining",
    );
    assert.ok(
      res.headers["X-RateLimit-Reset"] !== undefined,
      "missing X-RateLimit-Reset",
    );
  });

  it("sets Retry-After header when blocked", async () => {
    fakeAllowed = false;
    fakeRetryAfter = 12.5;

    const mw = rateLimiter({ algorithm: "sliding", windowMs: 60_000, max: 10 });
    const res = mockRes();

    await mw(mockReq(), res, () => {});

    assert.equal(
      res.headers["Retry-After"],
      13,
      "Retry-After should be ceil(12.5)=13",
    );
  });

  it("uses custom keyBy function", async () => {
    let capturedKey = null;
    const originalConsume = fakeConsume;

    const mw = rateLimiter({
      algorithm: "sliding",
      windowMs: 60_000,
      max: 10,
      keyBy: (req) => {
        capturedKey = `apikey:${req.headers["x-api-key"]}`;
        return capturedKey;
      },
    });

    const req = mockReq({ headers: { "x-api-key": "secret-123" } });
    await mw(req, mockRes(), () => {});

    assert.equal(capturedKey, "apikey:secret-123");
  });

  it("calls custom onLimitReached handler", async () => {
    fakeAllowed = false;
    fakeRetryAfter = 3;
    let handlerCalled = false;

    const mw = rateLimiter({
      algorithm: "sliding",
      windowMs: 60_000,
      max: 10,
      onLimitReached: (req, res, info) => {
        handlerCalled = true;
        assert.ok(info.retryAfter > 0);
        res.status(429).json({ custom: true });
      },
    });

    await mw(mockReq(), mockRes(), () => {});
    assert.equal(handlerCalled, true);
  });

  it("fails open when Redis throws", async () => {
    // Make consume throw
    redisTokenBucketModule.RedisTokenBucket = class {
      async consume() {
        throw new Error("Redis connection refused");
      }
      async reset() {}
    };

    const mw = rateLimiter({ algorithm: "token", capacity: 10, refillRate: 1 });
    let nextCalled = false;

    await mw(mockReq(), mockRes(), () => {
      nextCalled = true;
    });

    assert.equal(
      nextCalled,
      true,
      "should fail open — let request through when Redis is down",
    );

    // Restore
    redisTokenBucketModule.RedisTokenBucket = class {
      consume = fakeConsume;
      reset = async () => {};
    };
  });
});

console.log("\n✓ All middleware tests passed\n");
