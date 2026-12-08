// A Map that keeps at most `max` entries and drops the oldest one when full.
//
// Why: several caches in server.js are keyed by site + date range (or by a
// similar per-request key). Each new range a viewer opens adds an entry that
// was never removed, so the heap kept growing until Node ran out of memory
// (2026-12-08: "JavaScript heap out of memory" on the Starter plan, 502s).
// Capping them keeps memory flat; an evicted entry is simply pulled again.
class BoundedMap extends Map {
  constructor(max = 40) {
    super();
    this.max = max;
  }
  set(key, value) {
    if (this.has(key)) this.delete(key);
    super.set(key, value);
    while (this.size > this.max) this.delete(this.keys().next().value);
    return this;
  }
}

module.exports = { BoundedMap };
