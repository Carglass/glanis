import { describe, expect, it } from "vitest";
import { IdleTimer } from "./idle";

describe("IdleTimer", () => {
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
