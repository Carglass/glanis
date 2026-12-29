import { describe, expect, it } from "vite-plus/test";
import { addDays, dayOf, dayRange, instantOf, minuteOf, weekStart } from "./time";

describe("clinic time", () => {
  it("reads instants in the clinic's zone, not the browser's", () => {
    const ms = Date.parse("2026-06-01T22:30:00Z");
    expect(dayOf(ms, "Europe/Paris")).toBe("2026-06-02");
    expect(minuteOf(ms, "Europe/Paris")).toBe(30);
    expect(dayOf(ms, "America/New_York")).toBe("2026-06-01");
  });

  it("spans whole clinic days across daylight-saving changes", () => {
    expect(dayRange("2026-09-06", 1, "America/Santiago").from).toBe("2026-09-06T04:00:00.000Z");
    expect(dayRange("2026-03-29", 1, "Europe/Paris")).toEqual({
      from: "2026-03-28T23:00:00.000Z",
      to: "2026-03-29T22:00:00.000Z",
    });
    expect(instantOf("2026-10-25", 150, "Europe/Paris")).toBe(Date.parse("2026-10-25T00:30:00Z"));
  });

  it("does calendar arithmetic on plain days", () => {
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
    expect(weekStart("2026-06-04")).toBe("2026-06-01");
    expect(weekStart("2026-06-07")).toBe("2026-06-01");
  });
});
