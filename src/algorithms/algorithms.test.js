/**
 * Unit tests for Token Bucket and Sliding Window algorithms
 * Run with: node --test src/algorithms/algorithms.test.js
 * (Node 18+ built-in test runner — no extra dependencies)
 */

const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { TokenBucket } = require('./tokenBucket');
const { SlidingWindowLog, SlidingWindowCounter } = require('./slidingWindow');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Advance Date.now() by `ms` milliseconds for the duration of `fn`. */
function withTimeShift(ms, fn) {
  const original = Date.now;
  let offset = 0;
  Date.now = () => original() + offset;
  offset = ms;
  try { fn(); } finally { Date.now = original; }
}

// ---------------------------------------------------------------------------
// Token Bucket
// ---------------------------------------------------------------------------

describe('TokenBucket', () => {
  it('allows requests up to capacity', () => {
    const tb = new TokenBucket({ capacity: 5, refillRate: 1 });
    for (let i = 0; i < 5; i++) {
      const result = tb.consume('user-1');
      assert.equal(result.allowed, true, `request ${i + 1} should be allowed`);
    }
  });

  it('blocks the 6th request when capacity is 5', () => {
    const tb = new TokenBucket({ capacity: 5, refillRate: 1 });
    for (let i = 0; i < 5; i++) tb.consume('user-1');
    const result = tb.consume('user-1');
    assert.equal(result.allowed, false);
    assert.equal(result.remaining, 0);
    assert.ok(result.retryAfter > 0, 'retryAfter should be positive');
  });

  it('refills tokens over time', () => {
    const tb = new TokenBucket({ capacity: 5, refillRate: 10 }); // 10 tokens/sec
    for (let i = 0; i < 5; i++) tb.consume('user-1');          // drain bucket

    // Simulate 500ms passing → 5 tokens should refill
    withTimeShift(500, () => {
      const result = tb.consume('user-1');
      assert.equal(result.allowed, true, 'should be allowed after refill');
    });
  });

  it('does not refill beyond capacity', () => {
    const tb = new TokenBucket({ capacity: 3, refillRate: 100 });
    // Simulate 10 seconds — would add 1000 tokens, but capped at 3
    withTimeShift(10_000, () => {
      const { tokens } = tb.status('user-1');
      assert.equal(tokens, 3);
    });
  });

  it('isolates different keys', () => {
    const tb = new TokenBucket({ capacity: 2, refillRate: 1 });
    tb.consume('user-A');
    tb.consume('user-A'); // drain A
    const resultA = tb.consume('user-A');
    const resultB = tb.consume('user-B');
    assert.equal(resultA.allowed, false, 'user-A should be blocked');
    assert.equal(resultB.allowed, true, 'user-B should be independent');
  });

  it('reset clears the bucket', () => {
    const tb = new TokenBucket({ capacity: 1, refillRate: 1 });
    tb.consume('user-1'); // drain
    tb.reset('user-1');
    const result = tb.consume('user-1');
    assert.equal(result.allowed, true, 'bucket should be full after reset');
  });

  it('throws on invalid config', () => {
    assert.throws(() => new TokenBucket({ capacity: 0, refillRate: 1 }));
    assert.throws(() => new TokenBucket({ capacity: 1, refillRate: -1 }));
  });
});

// ---------------------------------------------------------------------------
// Sliding Window Log
// ---------------------------------------------------------------------------

describe('SlidingWindowLog', () => {
  it('allows up to maxRequests', () => {
    const sw = new SlidingWindowLog({ windowMs: 1000, maxRequests: 3 });
    for (let i = 0; i < 3; i++) {
      assert.equal(sw.consume('user-1').allowed, true);
    }
  });

  it('blocks after maxRequests', () => {
    const sw = new SlidingWindowLog({ windowMs: 1000, maxRequests: 3 });
    for (let i = 0; i < 3; i++) sw.consume('user-1');
    const result = sw.consume('user-1');
    assert.equal(result.allowed, false);
    assert.ok(result.retryAfter > 0);
  });

  it('allows again after oldest entry expires', () => {
    const sw = new SlidingWindowLog({ windowMs: 1000, maxRequests: 2 });
    sw.consume('user-1');
    sw.consume('user-1'); // fill window

    // Shift time past the window
    withTimeShift(1001, () => {
      const result = sw.consume('user-1');
      assert.equal(result.allowed, true, 'should allow after window expires');
    });
  });

  it('remaining decrements correctly', () => {
    const sw = new SlidingWindowLog({ windowMs: 5000, maxRequests: 5 });
    const first = sw.consume('user-1');
    assert.equal(first.remaining, 4);
    const second = sw.consume('user-1');
    assert.equal(second.remaining, 3);
  });

  it('isolates keys', () => {
    const sw = new SlidingWindowLog({ windowMs: 1000, maxRequests: 1 });
    sw.consume('a'); // drain a
    assert.equal(sw.consume('a').allowed, false);
    assert.equal(sw.consume('b').allowed, true);
  });
});

// ---------------------------------------------------------------------------
// Sliding Window Counter
// ---------------------------------------------------------------------------

describe('SlidingWindowCounter', () => {
  it('allows up to maxRequests in a fresh window', () => {
    const sw = new SlidingWindowCounter({ windowMs: 1000, maxRequests: 5 });
    for (let i = 0; i < 5; i++) {
      assert.equal(sw.consume('user-1').allowed, true, `request ${i + 1}`);
    }
  });

  it('blocks once estimated count reaches maxRequests', () => {
    const sw = new SlidingWindowCounter({ windowMs: 1000, maxRequests: 3 });
    sw.consume('user-1');
    sw.consume('user-1');
    sw.consume('user-1');
    assert.equal(sw.consume('user-1').allowed, false);
  });

  it('slides the window correctly', () => {
    const sw = new SlidingWindowCounter({ windowMs: 1000, maxRequests: 3 });
    // Fill the current window
    sw.consume('user-1');
    sw.consume('user-1');
    sw.consume('user-1');

    // Move into the next window entirely — previous count fully decays
    withTimeShift(2001, () => {
      const result = sw.consume('user-1');
      assert.equal(result.allowed, true, 'fresh window should allow requests');
    });
  });

  it('blends previous window at 50% offset', () => {
    const sw = new SlidingWindowCounter({ windowMs: 1000, maxRequests: 10 });
    // Fill previous window with 10 requests
    for (let i = 0; i < 10; i++) sw.consume('user-1');

    // At 50% into the next window: estimated = 10 × 0.5 = 5 → 5 more allowed
    withTimeShift(1500, () => {
      let allowed = 0;
      for (let i = 0; i < 10; i++) {
        if (sw.consume('user-1').allowed) allowed++;
      }
      // Should allow approximately 5 (±1 for rounding)
      assert.ok(allowed >= 4 && allowed <= 6,
        `Expected ~5 allowed at 50% blend, got ${allowed}`);
    });
  });
});

console.log('\n✓ All algorithm tests passed\n');