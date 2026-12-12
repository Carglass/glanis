import type { PatientAppointment } from "@glanis/api-contract";
import { describe, expect, it } from "vitest";
import { canChange, checkInAvailability, dateLabelIn, dayIn, slotsByDay, sortAppointments, timeIn } from "./scheduling";

const appt = (over: Partial<PatientAppointment>): PatientAppointment => ({
  revision: 1,
  id: "a",
  clinicianId: "c" as never,
  clinicianName: "Dr. C",
  appointmentTypeId: "t",
  appointmentTypeName: "Follow-up",
  start: "2026-06-04T07:00:00.000Z",
  end: "2026-06-04T07:15:00.000Z",
  status: "scheduled",
  reasonForVisit: null,
  checkedInAt: null,
  changeableUntil: "2026-06-03T07:00:00.000Z",
  checkInOpensAt: "2026-06-04T06:00:00.000Z",
  checkInClosesAt: "2026-06-04T07:30:00.000Z",
  checkInCodeRequired: false,
  ...over,
});

describe("patient scheduling helpers", () => {
  it("offers self-check-in only inside its window", () => {
    const a = appt({});
    expect(checkInAvailability(a, new Date("2026-06-04T05:59:00Z"))).toBe("too-early");
    expect(checkInAvailability(a, new Date("2026-06-04T06:30:00Z"))).toBe("open");
    expect(checkInAvailability(a, new Date("2026-06-04T07:31:00Z"))).toBe("closed");
    expect(checkInAvailability(appt({ status: "checked_in" }), new Date())).toBe("done");
    expect(checkInAvailability(appt({ status: "cancelled", checkInOpensAt: null }), new Date())).toBe("unavailable");
    expect(canChange(a, new Date("2026-06-02T00:00:00Z"))).toBe(true);
    expect(canChange(a, new Date("2026-06-03T08:00:00Z"))).toBe(false);
  });

  it("groups slots by the clinic's day, not the phone's", () => {
    const slot = (start: string) => ({ clinicianId: "c" as never, clinicianName: "C", start, end: start });
    const days = slotsByDay([slot("2026-06-02T22:30:00.000Z"), slot("2026-06-02T07:00:00.000Z")], "Europe/Paris");
    expect(days.map((d) => [d.day, d.slots.length])).toEqual([
      ["2026-06-02", 1],
      ["2026-06-03", 1],
    ]);
    expect(dayIn("2026-06-02T22:30:00.000Z", "America/New_York")).toBe("2026-06-02");
    expect(timeIn("2026-06-02T22:30:00.000Z", "Europe/Paris")).toBe("00:30");
    expect(dateLabelIn("2026-06-02T22:30:00.000Z", "Europe/Paris")).toBe("Wed 3 Jun");
    // A zone the device does not know falls back to device time instead of throwing.
    expect(() => dayIn("2026-06-02T22:30:00.000Z", "Not/AZone")).not.toThrow();
  });

  it("lists upcoming visits first, soonest first", () => {
    const now = new Date("2026-06-03T00:00:00Z");
    const later = appt({ id: "later", start: "2026-06-10T07:00:00.000Z", end: "2026-06-10T07:15:00.000Z" });
    const soon = appt({ id: "soon" });
    const past = appt({ id: "past", status: "checked_in", start: "2026-06-01T07:00:00.000Z" });
    expect(sortAppointments([past, later, soon], now).map((a) => a.id)).toEqual(["soon", "later", "past"]);
  });
});
