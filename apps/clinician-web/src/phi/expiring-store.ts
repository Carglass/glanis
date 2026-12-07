/**
 * Opened PHI held in memory only, each entry with a wall-clock expiry (ADR-0003 §7, ADR-0008 §5).
 *
 * A timer alone is not enough: browsers throttle or suspend timers in background tabs, so a
 * 5-minute timeout may fire much later. Every read therefore re-checks `expiresAt` against the
 * clock, and the owner calls `purgeExpired()` on `visibilitychange` and `focus` (see
 * `watchExpiry`), so content past its expiry is wiped before the page can render it again.
 *
 * Nothing here touches persistent storage.
 */
export class ExpiringStore<K, V> {
  private readonly entries = new Map<K, { readonly value: V; readonly expiresAt: number }>();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private version = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Stores `value` until `ttlMs` from now. */
  set(key: K, value: V, ttlMs: number): void {
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
    this.changed();
  }

  /**
   * The value, or `undefined` once expired, whether or not a (possibly throttled) timer has fired.
   * An expired entry is wiped in a microtask, so reading during a React render never notifies
   * subscribers synchronously.
   */
  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      queueMicrotask(() => this.purgeExpired());
      return undefined;
    }
    return entry.value;
  }

  expiresAt(key: K): number | undefined {
    const entry = this.entries.get(key);
    return entry && entry.expiresAt > this.now() ? entry.expiresAt : undefined;
  }

  delete(key: K): void {
    if (this.entries.delete(key)) this.changed();
  }

  /** Deletes every entry whose key matches. */
  deleteWhere(predicate: (key: K) => boolean): void {
    let removed = false;
    for (const key of [...this.entries.keys()]) {
      if (predicate(key)) removed = this.entries.delete(key) || removed;
    }
    if (removed) this.changed();
  }

  clear(): void {
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.changed();
  }

  /** Wipes every expired entry. Returns how many were wiped. */
  purgeExpired(): number {
    const now = this.now();
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        removed++;
      }
    }
    if (removed > 0) this.changed();
    else this.schedule();
    return removed;
  }

  get size(): number {
    return this.entries.size;
  }

  /** A number that changes whenever the contents do (a `useSyncExternalStore` snapshot). */
  snapshot = (): number => this.version;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private changed(): void {
    this.version++;
    this.schedule();
    for (const listener of [...this.listeners]) listener();
  }

  /** Arms one timer for the earliest expiry. A late (throttled) timer is caught by `get` and `watchExpiry`. */
  private schedule(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    let next = Number.POSITIVE_INFINITY;
    for (const entry of this.entries.values()) next = Math.min(next, entry.expiresAt);
    if (next === Number.POSITIVE_INFINITY) return;
    this.timer = setTimeout(() => this.purgeExpired(), Math.max(0, next - this.now()));
  }
}

/** Purges expired entries whenever the page becomes visible or focused again. Returns an unsubscribe. */
export function watchExpiry(
  store: { purgeExpired(): number },
  target: Pick<Window, "addEventListener" | "removeEventListener"> & {
    document?: Pick<Document, "addEventListener" | "removeEventListener">;
  },
): () => void {
  const purge = () => {
    store.purgeExpired();
  };
  target.addEventListener("focus", purge);
  target.addEventListener("pageshow", purge);
  target.document?.addEventListener("visibilitychange", purge);
  return () => {
    target.removeEventListener("focus", purge);
    target.removeEventListener("pageshow", purge);
    target.document?.removeEventListener("visibilitychange", purge);
  };
}
