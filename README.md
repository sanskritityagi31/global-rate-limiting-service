# Global Rate Limiting Service

A distributed, production-grade rate limiting service built with Node.js, Redis, Docker, and k6. Implements token bucket and sliding window algorithms with Redis-based sharding via consistent hashing.

---

## Features

- **Two algorithms** — Token Bucket (burst-tolerant) and Sliding Window (smooth, accurate)
- **Atomic enforcement** — all limit checks run as Lua scripts inside Redis, preventing race conditions across concurrent requests
- **Consistent hashing** — keys are distributed across Redis shards using a virtual node hash ring; adding or removing a node remaps only ~1/N keys
- **Express middleware** — plug-in `rateLimiter()` factory with configurable algorithm, key extractor, and custom handlers
- **Standard headers** — every response includes `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` on 429s
- **Fail open** — if Redis is unreachable, requests are allowed through rather than causing an outage
- **Validated under load** — k6 load test confirms ~50K req/min capacity with <10ms p95 latency on Linux

---

## Architecture

```
Client
  │
  ▼
Express API (Node.js)
  │
  ├─ rateLimiter() middleware
  │     extracts key → calls Redis Lua script atomically
  │
  └─ ShardedRedisPool
        ConsistentHashRing → routes key to correct shard
        │
        ├── redis-1:6379
        ├── redis-2:6379
        └── redis-3:6379
```

Each Redis shard is independent — no replication, no cluster protocol. The consistent hash ring ensures a given key always hits the same shard, so rate limit state is never split.

---

## Project Structure

```
├── Dockerfile
├── docker-compose.yml
├── k6/
│   └── loadtest.js
└── src/
    ├── app.js
    ├── algorithms/
    │   ├── tokenBucket.js        # In-memory Token Bucket
    │   └── slidingWindow.js      # In-memory Sliding Window (Log + Counter variants)
    ├── middleware/
    │   └── rateLimiter.js        # Express middleware factory
    └── redis/
        ├── redisClient.js        # Single-node ioredis client
        ├── redisTokenBucket.js   # Redis-backed Token Bucket (Lua)
        ├── redisSlidingWindow.js # Redis-backed Sliding Window (Lua)
        ├── consistentHash.js     # Hash ring with virtual nodes
        └── shardedPool.js        # Multi-shard Redis pool
```

---

## Getting Started

### Prerequisites

- Node.js 18+
- Docker Desktop

### Run locally (single Redis node)

```bash
npm install
docker run -d -p 6379:6379 redis:7-alpine
node src/app.js
```

### Run with Docker Compose (3 Redis shards)

```bash
npm run docker:up
npm run docker:logs
```

All 4 containers start in order — Redis shards health-checked before the API boots.

### Useful commands

```bash
npm run docker:up      # build and start all containers
npm run docker:down    # stop and remove containers
npm run docker:logs    # tail API logs
npm run docker:ps      # show container status
npm test               # run algorithm unit tests (16 tests)
```

---

## API Endpoints

| Endpoint           | Limit                   | Algorithm      |
| ------------------ | ----------------------- | -------------- |
| `GET /health`      | none                    | —              |
| `GET /api/public`  | 1000 req/min per IP     | Sliding window |
| `GET /api/private` | 100 req/min per API key | Sliding window |
| `GET /api/burst`   | 20 tokens, refill 5/sec | Token bucket   |

### Rate limit headers

Every response includes:

```
X-RateLimit-Limit:     1000
X-RateLimit-Remaining: 999
X-RateLimit-Reset:     1712345678
```

When rate limited (`429 Too Many Requests`):

```json
{
  "error": "Too Many Requests",
  "message": "Rate limit exceeded. Try again in 3s.",
  "retryAfter": 3
}
```

---

## Algorithms

### Token Bucket

Each key gets a bucket that holds up to `capacity` tokens, refilled at `refillRate` tokens/second. Requests consume one token. Allows short bursts up to capacity, then enforces a smooth long-term rate.

```
capacity:   20 tokens
refillRate: 5 tokens/sec
→ burst 20 requests instantly, then 5/sec sustained
```

### Sliding Window Counter

Tracks requests across two adjacent fixed windows and blends their counts by elapsed fraction:

```
estimated = prevCount × (1 - elapsedFraction) + currCount
```

O(1) memory per key, ~0.1% accuracy vs exact log approach. Redis-friendly — stores only 3 integers per key.

---

## Redis Lua Scripts

Both algorithms run as atomic Lua scripts loaded via `SCRIPT LOAD` and executed with `EVALSHA`. Because Redis is single-threaded and Lua executes without interruption, there are no race conditions between the read and the write — even under thousands of concurrent requests.

Token bucket script (simplified):

```lua
local tokens     = tonumber(redis.call('HGET', key, 'tokens')) or capacity
local elapsed    = (now - lastRefill) / 1000
tokens           = math.min(capacity, tokens + elapsed * refillRate)

if tokens >= 1 then
  tokens = tokens - 1
  -- allowed
else
  -- blocked, return retryAfter
end

redis.call('HMSET', key, 'tokens', tokens, 'lastRefillTime', now)
```

---

## Consistent Hashing

The `ConsistentHashRing` places each Redis node at 150 virtual positions on a 32-bit ring (MD5-based). A key is hashed to a position, then assigned to the first node clockwise.

Results with 3 nodes, 150 vnodes each:

```
redis-1:6379 → 150 slots = 33.3%
redis-2:6379 → 150 slots = 33.3%
redis-3:6379 → 150 slots = 33.3%

Node removed: only 35.7% of keys remapped (expected ~33%)
```

---

## Load Testing

Run the k6 load test inside Docker for accurate latency numbers (avoids Windows/Mac Docker Desktop overhead):

```bash
# Windows PowerShell
Get-Content k6/loadtest.js | docker run --rm -i `
  --network global-rate-limiting-service_rate-limiter-net `
  grafana/k6 run --env BASE_URL=http://api:3000 -

# Linux / Mac
docker run --rm -i \
  --network global-rate-limiting-service_rate-limiter-net \
  grafana/k6 run --env BASE_URL=http://api:3000 - < k6/loadtest.js
```

### Results (inside Docker network, Linux)

```
Total requests   : ~84,000
Avg req/sec      : 833  (~50K/min)
p95 latency      : <10ms
p99 latency      : <15ms
Rate limited     : <5%
Error rate       : 0.000%
```

The test ramps from 50 → 833 req/sec over 60 seconds, holds for 60 seconds, then ramps down.

---

## Configuration

| Environment variable | Default     | Description                                          |
| -------------------- | ----------- | ---------------------------------------------------- |
| `PORT`               | `3000`      | HTTP port                                            |
| `REDIS_NODES`        | —           | Comma-separated `host:port` list for sharded mode    |
| `REDIS_HOST`         | `127.0.0.1` | Single-node host (used when `REDIS_NODES` is unset)  |
| `REDIS_PORT`         | `6379`      | Single-node port                                     |
| `REDIS_PASSWORD`     | —           | Redis auth password                                  |
| `NODE_ENV`           | —           | Set to `production` for production rate limit values |

---

## Tech Stack

- **Node.js 20** — runtime
- **Express 4** — HTTP framework
- **ioredis 5** — Redis client with Lua script support
- **Redis 7** — rate limit state store
- **Docker / Docker Compose** — containerization
- **k6** — load testing
