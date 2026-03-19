/**
 * Consistent Hash Ring
 *
 * Places each Redis node at multiple points on a virtual ring (virtual nodes
 * / vnodes). A key is hashed to a position on the ring, then assigned to the
 * first node clockwise from that position.
 *
 * Benefits:
 *  - Adding a node only moves ~1/N of existing keys
 *  - Removing a node only moves that node's keys to the next one
 *  - Even distribution via virtual nodes (default: 150 vnodes per node)
 */

const crypto = require("crypto");

class ConsistentHashRing {
  /**
   * @param {string[]} nodes        - Array of node identifiers e.g. ['redis-1:6379', 'redis-2:6379']
   * @param {number}  [vnodes=150]  - Virtual nodes per physical node (more = better distribution)
   */
  constructor(nodes = [], vnodes = 150) {
    this.vnodes = vnodes;
    this._ring = new Map(); // position(number) → nodeId(string)
    this._sorted = []; // sorted array of ring positions

    nodes.forEach((node) => this.addNode(node));
  }

  // ---------------------------------------------------------------------------
  // Hash function — MD5 truncated to 32-bit unsigned int
  // Fast enough for routing, consistent across Node versions
  // ---------------------------------------------------------------------------
  _hash(key) {
    return crypto.createHash("md5").update(key).digest().readUInt32BE(0); // first 4 bytes as unsigned int
  }

  /**
   * Add a node to the ring.
   * Creates `vnodes` virtual points spread around the ring.
   * @param {string} nodeId
   */
  addNode(nodeId) {
    for (let i = 0; i < this.vnodes; i++) {
      const position = this._hash(`${nodeId}:vnode:${i}`);
      this._ring.set(position, nodeId);
    }
    this._rebuildSorted();
  }

  /**
   * Remove a node from the ring.
   * Its keys will automatically fall to the next node clockwise.
   * @param {string} nodeId
   */
  removeNode(nodeId) {
    for (let i = 0; i < this.vnodes; i++) {
      const position = this._hash(`${nodeId}:vnode:${i}`);
      this._ring.delete(position);
    }
    this._rebuildSorted();
  }

  /**
   * Rebuild the sorted positions array after ring changes.
   * @private
   */
  _rebuildSorted() {
    this._sorted = Array.from(this._ring.keys()).sort((a, b) => a - b);
  }

  /**
   * Get the node responsible for a given key.
   * Finds the first ring position >= hash(key), wrapping around to position 0.
   *
   * @param {string} key
   * @returns {string} nodeId
   * @throws if the ring is empty
   */
  getNode(key) {
    if (this._sorted.length === 0) {
      throw new Error("Hash ring is empty — add at least one node");
    }

    const hash = this._hash(key);

    // Binary search for the first position >= hash
    let lo = 0,
      hi = this._sorted.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this._sorted[mid] < hash) lo = mid + 1;
      else hi = mid;
    }

    // If hash is beyond the last position, wrap around to the first node
    const position =
      this._sorted[lo] >= hash ? this._sorted[lo] : this._sorted[0];

    return this._ring.get(position);
  }

  /**
   * Show how many virtual slots each physical node owns.
   * Useful for verifying distribution is even.
   * @returns {Object} { nodeId: slotCount }
   */
  distribution() {
    const counts = {};
    for (const nodeId of this._ring.values()) {
      counts[nodeId] = (counts[nodeId] || 0) + 1;
    }
    return counts;
  }

  get size() {
    return new Set(this._ring.values()).size;
  }
}

module.exports = { ConsistentHashRing };
