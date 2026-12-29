import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ExpiringStore, watchExpiry } from "./expiring-store";

describe("ExpiringStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T09:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("returns a value until its TTL, then wipes it when the timer fires", () => {
    const store = new ExpiringStore<string, string>();
    const changes = vi.fn();
    store.subscribe(changes);
    store.set("a", "opened content", 5_000);
    expect(store.get("a")).toBe("opened content");
    expect(store.expiresAt("a")).toBe(Date.now() + 5_000);
    vi.advanceTimersByTime(4_999);
    expect(store.get("a")).toBe("opened content");
    vi.advanceTimersByTime(1);
    expect(store.size).toBe(0);
    expect(store.get("a")).toBeUndefined();
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it("hides content past its expiry even when the timer has not fired (throttled background tab)", async () => {
    let now = Date.now();
    const store = new ExpiringStore<string, string>(() => now);
    store.set("a", "opened content", 5_000);
    // The wall clock moves on while the (throttled) timer never runs.
    now += 60_000;
    expect(store.get("a")).toBeUndefined();
    expect(store.expiresAt("a")).toBeUndefined();
    await Promise.resolve();
    expect(store.size).toBe(0);
  });

  it("purges on focus and visibility changes", () => {
    let now = Date.now();
    const store = new ExpiringStore<string, string>(() => now);
    const win = new EventTarget();
    const doc = new EventTarget();
    const stop = watchExpiry(store, Object.assign(win, { document: doc }) as never);
    store.set("a", "x", 1_000);
    store.set("b", "y", 10_000);
    now += 2_000;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(store.size).toBe(1);
    now += 10_000;
    win.dispatchEvent(new Event("focus"));
    expect(store.size).toBe(0);
    stop();
  });

  it("deletes by key prefix and clears everything", () => {
    const store = new ExpiringStore<string, string>();
    store.set("s1/v1", "a", 5_000);
    store.set("s1/v2", "b", 5_000);
    store.set("s2/v1", "c", 5_000);
    store.deleteWhere((k) => k.startsWith("s1/"));
    expect(store.get("s1/v1")).toBeUndefined();
    expect(store.get("s2/v1")).toBe("c");
    store.clear();
    expect(store.size).toBe(0);
  });
});
