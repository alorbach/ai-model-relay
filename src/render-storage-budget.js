'use strict';

// One ledger for the two exclusively locked private stores. Recovery must open
// every configured store before admissions. Mutations below are synchronous:
// independent store queues cannot both spend the same remaining capacity.
class RenderStorageBudget {
  constructor({ maxTotalBytes = 50 * 1024 ** 3, getMaxTotalBytes } = {}) {
    this.getMaximum = getMaxTotalBytes || (() => maxTotalBytes);
    this.scopes = new Map();
    this.cleanups = new Map();
    this.cleanupPromise = null;
    this.initializer = null;
    this.readyPromise = null;
  }
  initializeWith(initializer) { this.initializer = initializer; }
  ready() {
    if (!this.readyPromise) this.readyPromise = Promise.resolve().then(() => {
      if (!this.initializer) throw new Error('Shared storage recovery is not configured');
      return this.initializer();
    });
    return this.readyPromise;
  }
  recover(scope, entries, cleanup) {
    // Existing state may exceed a newly reduced limit. Keep and charge it; only
    // new allocations fail. Metadata remains authoritative across restarts.
    this.scopes.set(scope, new Map(entries));
    if (cleanup) this.cleanups.set(scope, cleanup);
  }
  async prepareReservation() {
    await this.ready();
    // Run outside each store's mutation queue: cleanup acquires those queues
    // itself. Concurrent admissions share this sweep, avoiding a queue cycle.
    if (!this.cleanupPromise) {
      const operation = Promise.all([...this.cleanups.values()].map(cleanup => cleanup()));
      this.cleanupPromise = operation;
      operation.then(() => { this.cleanupPromise = null; }, () => { this.cleanupPromise = null; });
    }
    await this.cleanupPromise;
  }
  total() {
    let total = 0;
    for (const entries of this.scopes.values()) for (const bytes of entries.values()) total += bytes;
    return total;
  }
  charge(scope, id, bytes) {
    const entries = this.scopes.get(scope);
    if (!entries || !Number.isSafeInteger(bytes) || bytes < 1) throw new Error('Invalid shared storage charge');
    const previous = entries.get(id) || 0;
    const maximum = this.getMaximum();
    if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error('Invalid shared storage maximum');
    const next = this.total() - previous + bytes;
    if (!Number.isSafeInteger(next) || (bytes > previous && next > maximum)) {
      throw Object.assign(new Error('Shared upload and artifact storage budget exceeded'), { code: 'LIMIT_EXCEEDED' });
    }
    entries.set(id, bytes);
  }
  release(scope, id) { this.scopes.get(scope)?.delete(id); }
  snapshot() { return { max_total_bytes: this.getMaximum(), reserved_bytes: this.total(), shared: true }; }
}

module.exports = { RenderStorageBudget };
