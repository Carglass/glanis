import { describe, expect, it } from "vite-plus/test";
import { IdleTimer, idleLockMs } from "./idle";

describe("IdleTimer", () => {
  it("caps local activity at absolute expiry even when disconnected", () => {
    let now = 100;
    const timer = new IdleTimer(100, () => now, 250);
    now = 190;
    timer.activity();
    expect(timer.deadline).toBe(250);
    now = 250;
    timer.activity();
    expect(timer.expired()).toBe(true);
  });

  it("locks well before the server's idle limit, and after ten minutes without one", () => {
    expect(idleLockMs(20)).toBe(10_000);
    expect(idleLockMs(300)).toBe(240_000);
    expect(idleLockMs(null)).toBe(600_000);
  });

  it("expires on the wall clock, however late it is checked", () => {
    let now = 0;
    const timer = new IdleTimer(600_000, () => now);
    now = 599_999;
    expect(timer.expired()).toBe(false);
    timer.activity();
    now += 599_999;
    expect(timer.expired()).toBe(false);
    // A background tab whose interval was throttled for an hour still sees the deadline passed.
    now += 3_600_000;
    expect(timer.expired()).toBe(true);
  });

  it("keeps an active clinician's session alive at most once per interval", () => {
    let now = 0;
    const timer = new IdleTimer(600_000, () => now);
    now = 60_000;
    timer.activity();
    expect(timer.shouldPing(300_000)).toBe(false);
    now = 301_000;
    timer.activity();
    expect(timer.shouldPing(300_000)).toBe(true);
    expect(timer.shouldPing(300_000)).toBe(false);
  });
});
