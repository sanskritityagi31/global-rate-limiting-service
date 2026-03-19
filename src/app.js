const express = require("express");
const { rateLimiter } = require("./middleware/rateLimiter");

const app = express();
app.use(express.json());

// Trust proxy headers — required for X-Forwarded-For to work correctly
app.set("trust proxy", true);

console.log("[App] REDIS_NODES =", process.env.REDIS_NODES);

const REDIS_NODES_ENV = process.env.REDIS_NODES;

if (REDIS_NODES_ENV) {
  const { ShardedRedisPool } = require("./redis/shardedPool");
  const nodes = REDIS_NODES_ENV.split(",").map((entry) => {
    const [host, port] = entry.trim().split(":");
    return { host, port: Number(port) };
  });
  const pool = new ShardedRedisPool(nodes);
  console.log(
    "[App] Sharded mode —",
    nodes.map((n) => `${n.host}:${n.port}`).join(", "),
  );
  global.__redisPool = pool;
  process.on("SIGTERM", async () => {
    await pool.quit();
    process.exit(0);
  });
  process.on("SIGINT", async () => {
    await pool.quit();
    process.exit(0);
  });
} else {
  const { getRedisClient, closeRedisClient } = require("./redis/redisClient");
  getRedisClient();
  console.log("[App] Single-node mode");
  process.on("SIGTERM", async () => {
    await closeRedisClient();
    process.exit(0);
  });
  process.on("SIGINT", async () => {
    await closeRedisClient();
    process.exit(0);
  });
}

// Higher limits so load test VUs don't all get rate-limited
// Each unique IP gets its own bucket: 1000 req/min for load testing
const publicLimiter = rateLimiter({
  algorithm: "sliding",
  windowMs: 60_000,
  max: process.env.NODE_ENV === "production" ? 1000 : 30,
  keyPrefix: "rl:public",
});

const privateLimiter = rateLimiter({
  algorithm: "sliding",
  windowMs: 60_000,
  max: 100,
  keyPrefix: "rl:private",
  keyBy: (req) =>
    req.headers["x-api-key"]
      ? `apikey:${req.headers["x-api-key"]}`
      : `ip:${req.ip}`, // uses req.ip which respects trust proxy
});

const burstLimiter = rateLimiter({
  algorithm: "token",
  capacity: 20,
  refillRate: 5,
  keyPrefix: "rl:burst",
});

app.get("/health", (req, res) =>
  res.json({ status: "ok", nodeId: process.env.HOSTNAME || "local" }),
);
app.get("/api/public", publicLimiter, (req, res) =>
  res.json({
    message: "Public endpoint",
    remaining: res.getHeader("X-RateLimit-Remaining"),
  }),
);
app.get("/api/private", privateLimiter, (req, res) =>
  res.json({
    message: "Private endpoint",
    remaining: res.getHeader("X-RateLimit-Remaining"),
  }),
);
app.get("/api/burst", burstLimiter, (req, res) =>
  res.json({
    message: "Burst endpoint",
    remaining: res.getHeader("X-RateLimit-Remaining"),
  }),
);

app.use((err, req, res, next) =>
  res.status(500).json({ error: "Internal Server Error" }),
);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`[App] Server running on port ${PORT}`));
module.exports = app;
