/** Single-process fixed-window protection. Capacity fails closed; active counters are never evicted. */
export class BoundedRateLimit {
  private readonly entries = new Map<string, { count: number; expiresAt: number }>();
  constructor(private readonly limit: number, private readonly windowMs: number, private readonly capacity = 10_000) {}
  get size() { return this.entries.size; }

  /** Zero permits the request; a positive result is Retry-After in seconds. */
  take(key: string, now = Date.now()): number {
    let entry = this.entries.get(key);
    if (entry && entry.expiresAt <= now) { this.entries.delete(key); entry = undefined; }
    if (!entry) {
      if (this.entries.size >= this.capacity) {
        for (const [candidate, value] of this.entries) if (value.expiresAt <= now) this.entries.delete(candidate);
      }
      if (this.entries.size >= this.capacity) {
        let earliest = now + this.windowMs;
        for (const value of this.entries.values()) earliest = Math.min(earliest, value.expiresAt);
        return Math.max(1, Math.ceil((earliest - now) / 1000));
      }
      entry = { count: 0, expiresAt: now + this.windowMs };
      this.entries.set(key, entry);
    }
    if (entry.count >= this.limit) return Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
    entry.count++;
    return 0;
  }
}
