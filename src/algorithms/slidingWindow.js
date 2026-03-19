/**
 * Sliding Window Rate Limiter
 *
 * Tracks the exact timestamp of every request within the last `windowMs`.
 * Unlike a fixed window, there's no "reset spike" at window boundaries —
 * the window slides continuously with time.
 *
 * Two variants included:
 *   - SlidingWindowLog   : exact (stores every timestamp), O(n) memory per key
 *   - SlidingWindowCounter: approximate (blends two fixed windows), O(1) memory per key
 *
 * Pros: Smooth, accurate rate limiting with no edge-of-window bursts.
 * Cons: SlidingWindowLog memory grows with request count; use Counter for scale.
 */

// ---------------------------------------------------------------------------
// Variant 1: Sliding Window Log (exact)
// ---------------------------------------------------------------------------

class SlidingWindowLog {
  /**
   * @param {Object} options
   * @param {number} options.windowMs  - Window size in milliseconds
   * @param {number} options.maxRequests - Max requests allowed in the window
   */
  constructor({ windowMs, maxRequests }) {
    if (windowMs <= 0) throw new Error('windowMs must be > 0');
    if (maxRequests <= 0) throw new Error('maxRequests must be > 0');

    this.windowMs = windowMs;
    this.maxRequests = maxRequests;

    // key → sorted array of timestamps (ms)
    this._logs = new Map();
  }

  _getLogs(key) {
    if (!this._logs.has(key)) this._logs.set(key, []);
    return this._logs.get(key);
  }

  /**
   * Drop timestamps older than the current window.
   * @param {number[]} log
   * @param {number} now
   */
  _evict(log, now) {
    const cutoff = now - this.windowMs;
    // Logs are appended in order, so stale entries are always at the front
    let i = 0;
    while (i < log.length && log[i] <= cutoff) i++;
    if (i > 0) log.splice(0, i);
  }

  /**
   * Attempt to record a request.
   *
   * @param {string} key
   * @returns {{
   *   allowed: boolean,
   *   remaining: number,
   *   resetAt: number,    // ms timestamp when the oldest entry expires
   *   retryAfter: number  // seconds until next slot opens (0 if allowed)
   * }}
   */
  consume(key) {
    const now = Date.now();
    const log = this._getLogs(key);
    this._evict(log, now);

    if (log.length < this.maxRequests) {
      log.push(now);
      return {
        allowed: true,
        remaining: this.maxRequests - log.length,
        resetAt: log[0] + this.windowMs,
        retryAfter: 0,
      };
    }

    // Oldest entry determines when a slot opens
    const retryAfter = (log[0] + this.windowMs - now) / 1000;
    return {
      allowed: false,
      remaining: 0,
      resetAt: log[0] + this.windowMs,
      retryAfter: Math.ceil(retryAfter * 1000) / 1000,
    };
  }

  status(key) {
    const now = Date.now();
    const log = this._getLogs(key);
    this._evict(log, now);
    return { count: log.length, maxRequests: this.maxRequests };
  }

  reset(key) {
    this._logs.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Variant 2: Sliding Window Counter (approximate, O(1) memory)
// ---------------------------------------------------------------------------
// Uses two adjacent fixed windows and blends their counts by the fraction
// of the current window that overlaps with the previous one.
//
// Formula:
//   count = prevWindowCount × (1 - elapsedFraction) + currentWindowCount
//
// Accuracy: within ~0.1% of the exact log approach for uniform traffic.
// ---------------------------------------------------------------------------

class SlidingWindowCounter {
  /**
   * @param {Object} options
   * @param {number} options.windowMs    - Window size in milliseconds
   * @param {number} options.maxRequests - Max requests allowed in the window
   */
  constructor({ windowMs, maxRequests }) {
    if (windowMs <= 0) throw new Error('windowMs must be > 0');
    if (maxRequests <= 0) throw new Error('maxRequests must be > 0');

    this.windowMs = windowMs;
    this.maxRequests = maxRequests;

    // key → { prevCount, currCount, windowStart }
    this._store = new Map();
  }

  _getState(key) {
    const now = Date.now();
    if (!this._store.has(key)) {
      const state = { prevCount: 0, currCount: 0, windowStart: now };
      this._store.set(key, state);
      return state;
    }

    const state = this._store.get(key);
    const elapsed = now - state.windowStart;

    if (elapsed >= 2 * this.windowMs) {
      // Both windows are stale — start fresh
      state.prevCount = 0;
      state.currCount = 0;
      state.windowStart = now;
    } else if (elapsed >= this.windowMs) {
      // Slide: current becomes previous, start a fresh current window
      state.prevCount = state.currCount;
      state.currCount = 0;
      state.windowStart += this.windowMs;
    }

    return state;
  }

  /**
   * Estimate how many requests fall within the sliding window.
   * @param {{ prevCount: number, currCount: number, windowStart: number }} state
   * @param {number} now
   * @returns {number}
   */
  _estimate(state, now) {
    const elapsed = now - state.windowStart;
    const elapsedFraction = elapsed / this.windowMs;
    // Weight the previous window by how much it still overlaps
    return state.prevCount * (1 - elapsedFraction) + state.currCount;
  }

  /**
   * Attempt to record a request.
   *
   * @param {string} key
   * @returns {{
   *   allowed: boolean,
   *   remaining: number,
   *   resetAt: number,
   *   retryAfter: number
   * }}
   */
  consume(key) {
    const now = Date.now();
    const state = this._getState(key);
    const estimated = this._estimate(state, now);

    if (estimated < this.maxRequests) {
      state.currCount++;
      const remaining = Math.max(0, Math.floor(this.maxRequests - estimated - 1));
      return {
        allowed: true,
        remaining,
        resetAt: state.windowStart + this.windowMs,
        retryAfter: 0,
      };
    }

    // Estimate when count drops below maxRequests
    // prevCount × (1 - f) + currCount = maxRequests  →  solve for f
    const fNeeded = state.prevCount > 0
      ? 1 - (this.maxRequests - state.currCount) / state.prevCount
      : 1;
    const waitMs = Math.max(0, fNeeded * this.windowMs - (now - state.windowStart));

    return {
      allowed: false,
      remaining: 0,
      resetAt: state.windowStart + this.windowMs,
      retryAfter: Math.ceil(waitMs) / 1000,
    };
  }

  status(key) {
    const now = Date.now();
    const state = this._getState(key);
    return {
      estimatedCount: Math.ceil(this._estimate(state, now)),
      maxRequests: this.maxRequests,
    };
  }

  reset(key) {
    this._store.delete(key);
  }
}

module.exports = { SlidingWindowLog, SlidingWindowCounter };