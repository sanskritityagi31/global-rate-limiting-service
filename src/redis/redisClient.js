const Redis = require("ioredis");

let client = null;

function getRedisClient(options = {}) {
  if (client) return client;

  const host = options.host || process.env.REDIS_HOST || "127.0.0.1";
  const port = options.port || process.env.REDIS_PORT || 6379;

  console.log(`[Redis] connecting to ${host}:${port}`);

  client = new Redis({
    host,
    port,
    password: options.password || process.env.REDIS_PASSWORD || undefined,
    db: options.db || 0,
    retryStrategy(times) {
      if (times > 10) return null;
      return Math.min(times * 200, 10_000);
    },
    lazyConnect: false,
    enableOfflineQueue: true,
  });

  client.on("connect", () =>
    console.log(`[Redis] connected to ${host}:${port}`),
  );
  client.on("error", (err) => console.error("[Redis] error:", err.message));
  client.on("reconnecting", () =>
    console.log(`[Redis] reconnecting to ${host}:${port}...`),
  );

  return client;
}

async function closeRedisClient() {
  if (client) {
    await client.quit();
    client = null;
  }
}

module.exports = { getRedisClient, closeRedisClient };
