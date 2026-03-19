/**
 * Token Bucket Rate Limiter
 *
 * Each key (user/IP) gets a "bucket" that holds up to `capacity` tokens.
 * Tokens are added at a fixed `refillRate` per second.
 * Each request consumes 1 token. If the bucket is empty, the request is rejected.
 *
 * Pros: Allows short bursts up to `capacity`, smooth long-term rate.
 * Cons: A user can burn all tokens at once at the start of a window.
 */

class TokenBucket {
  /**
   * @param {Object} options
   * @param {number} options.capacity      - Max tokens the bucket can hold
   * @param {number} options.refillRate    - Tokens added per second
   * @param {number} [options.tokensPerRequest=1] - Tokens consumed per request
   */
  constructor({ capacity, refillRate, tokensPerRequest = 1 }) {
    if (capacity <= 0) throw new Error('capacity must be > 0');
    if (refillRate <= 0) throw new Error('refillRate must be > 0');

    this.capacity = capacity;
    this.refillRate = refillRate;         // tokens / second
    this.tokensPerRequest = tokensPerRequest;

    // In-memory store: key → { tokens, lastRefillTime }
    // In production this lives in Redis (see RedisTokenBucket)
    this._store = new Map();
  }

  /**
   * Returns the current bucket state for a key, creating it if missing.
   * @param {string} key
   * @returns {{ tokens: number, lastRefillTime: number }}
   */
  _getBucket(key) {
    if (!this._store.has(key)) {
      this._store.set(key, {
        tokens: this.capacity,          // start full
        lastRefillTime: Date.now(),
      });
    }
    return this._store.get(key);
  }

  /**
   * Refill tokens based on elapsed time since last refill.
   * @param {{ tokens: number, lastRefillTime: number }} bucket
   */
  _refill(bucket) {
    const now = Date.now();
    const elapsedSeconds = (now - bucket.lastRefillTime) / 1000;
    const tokensToAdd = elapsedSeconds * this.refillRate;

    bucket.tokens = Math.min(this.capacity, bucket.tokens + tokensToAdd);
    bucket.lastRefillTime = now;
  }

  /**
   * Attempt to consume tokens for a request.
   *
   * @param {string} key - Identifier (e.g. user ID, IP address)
   * @returns {{
   *   allowed: boolean,
   *   remaining: number,   // tokens left after this request
   *   retryAfter: number   // seconds until 1 token is available (0 if allowed)
   * }}
   */
  consume(key) {
    const bucket = this._getBucket(key);
    this._refill(bucket);

    if (bucket.tokens >= this.tokensPerRequest) {
      bucket.tokens -= this.tokensPerRequest;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfter: 0,
      };
    }

    // Calculate how long until enough tokens accumulate
    const deficit = this.tokensPerRequest - bucket.tokens;
    const retryAfter = deficit / this.refillRate;

    return {
      allowed: false,
      remaining: 0,
      retryAfter: Math.ceil(retryAfter * 1000) / 1000, // round to ms
    };
  }

  /**
   * Peek at bucket state without consuming.
   * @param {string} key
   * @returns {{ tokens: number, capacity: number }}
   */
  status(key) {
    const bucket = this._getBucket(key);
    this._refill(bucket);
    return {
      tokens: Math.floor(bucket.tokens),
      capacity: this.capacity,
    };
  }

  /**
   * Reset a bucket (useful for testing or admin resets).
   * @param {string} key
   */
  reset(key) {
    this._store.delete(key);
  }
}

module.exports = { TokenBucket };