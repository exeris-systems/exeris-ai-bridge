const WINDOW_MS = 60_000;

/** Clients tracked at once; past this the one seen longest ago is forgotten. */
const DEFAULT_MAX_CLIENTS = 10_000;

/** Absorbs rounding when the allowance does not divide a minute evenly. */
const TOLERANCE_MS = 0.01;

/**
 * An allowance per client: a full minute's worth may be spent at once, and it
 * comes back evenly over a minute.
 *
 * What is kept per client is the moment its allowance is whole again. The table
 * is bounded: entries are in the order they were last used, one whose allowance
 * is whole says nothing and is dropped, and at the limit the least recently
 * used entry makes room.
 */
export class RateLimiter {
  readonly #wholeAt = new Map<string, number>();

  constructor(
    private readonly perMinute: number,
    private readonly maxClients: number = DEFAULT_MAX_CLIENTS,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Spend `cost` requests. Returns 0 when allowed, else the whole seconds until it would be. */
  take(client: string, cost = 1): number {
    const now = this.now();
    const before = Math.max(this.#wholeAt.get(client) ?? now, now);
    const after = before + (cost * WINDOW_MS) / this.perMinute;
    const excess = after - now - WINDOW_MS;
    const allowed = excess <= TOLERANCE_MS;

    this.#wholeAt.delete(client);
    this.#evict(now);
    this.#wholeAt.set(client, allowed ? after : before);
    return allowed ? 0 : Math.max(1, Math.ceil((excess - TOLERANCE_MS) / 1000));
  }

  get size(): number {
    return this.#wholeAt.size;
  }

  #evict(now: number): void {
    for (const [client, wholeAt] of this.#wholeAt) {
      if (this.#wholeAt.size < this.maxClients && wholeAt > now) return;
      this.#wholeAt.delete(client);
    }
  }
}
