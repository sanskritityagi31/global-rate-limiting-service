/**
 * ShardedRedisPool
 *
 * Manages a pool of ioredis clients — one per Redis node.
 * Uses ConsistentHashRing to route every key to the correct node.
 *
 * Usage:
 *   const pool = new ShardedRedisPool([
 *     { host: 'redis-1', port: 6379 },
 *     { host: 'redis-2', port: 6379 },
 *     { host: 'redis-3', port: 6379 },
 *   ]);
 *
 *   const client = pool.getClient('user:42');  // always same node for this key
 *   await client.evalsha(sha, 1, 'user:42', ...args);
 */

const Redis = require("ioredis");
const { ConsistentHashRing } = require("./consistentHash");

class ShardedRedisPool {
  /**
   * @param {Array<{ host: string, port: number, password?: string }>} nodes
   * @param {Object} [options]
   * @param {number} [options.vnodes=150]     - Virtual nodes per shard for even distribution
   * @param {number} [options.connectTimeout=3000]
   */
  constructor(nodes, options = {}) {
    if (!nodes || nodes.length === 0) {
      throw new Error("ShardedRedisPool requires at least one node");
    }

    this._clients = new Map(); // nodeId → ioredis client
    this._ring = new ConsistentHashRing([], options.vnodes || 150);

    nodes.forEach((node) => this._addClient(node, options));
  }

  _addClient(nodeConfig, options = {}) {
    const nodeId = `${nodeConfig.host}:${nodeConfig.port}`;

    const client = new Redis({
      host: nodeConfig.host,
      port: nodeConfig.port,
      password: nodeConfig.password || process.env.REDIS_PASSWORD,
      connectTimeout: options.connectTimeout || 3000,
      retryStrategy(times) {
        if (times > 10) return null;
        return Math.min(times * 200, 5000);
      },
      enableOfflineQueue: true,
      lazyConnect: false,
    });

    client.on("connect", () => console.log(`[Redis] ${nodeId} connected`));
    client.on("error", (e) =>
      console.error(`[Redis] ${nodeId} error:`, e.message),
    );
    client.on("reconnecting", () =>
      console.log(`[Redis] ${nodeId} reconnecting...`),
    );

    this._clients.set(nodeId, client);
    this._ring.addNode(nodeId);

    return nodeId;
  }

  /**
   * Get the Redis client responsible for a given key.
   * Always returns the same client for the same key (consistent hashing).
   *
   * @param {string} key
   * @returns {Redis}
   */
  getClient(key) {
    const nodeId = this._ring.getNode(key);
    const client = this._clients.get(nodeId);
    if (!client) throw new Error(`No client found for node: ${nodeId}`);
    return client;
  }

  /**
   * Get the node ID that a key maps to (useful for debugging).
   * @param {string} key
   * @returns {string}
   */
  getNodeId(key) {
    return this._ring.getNode(key);
  }

  /**
   * Run a health check against all nodes.
   * @returns {Promise<Object>} { nodeId: 'ok' | 'error' }
   */
  async healthCheck() {
    const results = {};
    for (const [nodeId, client] of this._clients) {
      try {
        await client.ping();
        results[nodeId] = "ok";
      } catch (err) {
        results[nodeId] = `error: ${err.message}`;
      }
    }
    return results;
  }

  /**
   * Show key distribution across nodes.
   * @returns {Object} { nodeId: virtualSlotCount }
   */
  distribution() {
    return this._ring.distribution();
  }

  /**
   * Gracefully close all Redis connections.
   */
  async quit() {
    const promises = Array.from(this._clients.values()).map((c) => c.quit());
    await Promise.all(promises);
    this._clients.clear();
  }

  get nodeCount() {
    return this._clients.size;
  }
}

module.exports = { ShardedRedisPool };
