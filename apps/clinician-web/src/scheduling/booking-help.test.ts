import type { AppointmentType, Provider, ScheduleTemplate } from "@glanis/api-contract";
import { describe, expect, it } from "vite-plus/test";
import { blocksOn, bookingReadiness, emptySlotsMessage } from "./booking-help";

const brandt = { id: "clin-brandt", displayName: "Dr. Lucas Brandt" } as Provider;
const checkUp = {
  id: "t1",
  name: "Health check-up",
  durationMinutes: 15,
  patientBookable: true,
  active: true,
  noteTemplateId: null,
} as AppointmentType;
const block = (over: Partial<ScheduleTemplate> = {}) =>
  ({
    id: "b1",
    clinicianId: "clin-brandt",
    weekday: 1,
    startTime: "09:00",
    endTime: "12:00",
    slotMinutes: 15,
    effectiveFrom: "2026-01-01",
    effectiveTo: null,
    ...over,
  }) as ScheduleTemplate;

describe("booking help", () => {
  it("names what the clinic is missing before anyone can book", () => {
    expect(bookingReadiness({ types: [], providers: [brandt], templates: [] })).toEqual({
      canBook: false,
      canWalkIn: false,
      missing: ["no appointment types", "no bookable hours"],
    });
    expect(bookingReadiness({ types: [{ ...checkUp, active: false }], providers: [], templates: [] }).missing).toEqual([
      "no appointment types",
      "no physicians",
    ]);
    expect(bookingReadiness({ types: [checkUp], providers: [brandt], templates: [] })).toMatchObject({
      canBook: false,
      canWalkIn: true,
    });
    expect(bookingReadiness({ types: [checkUp], providers: [brandt], templates: [block()] })).toEqual({
      canBook: true,
      canWalkIn: true,
      missing: [],
    });
  });

  it("tells unconfigured hours apart from a full or elapsed day", () => {
    const day = { dayLabel: "Mon 1 Jun" };
    expect(emptySlotsMessage("no_schedule", day)).toMatch(/^No bookable hours are set up\. A practice administrator/);
    expect(emptySlotsMessage("no_schedule", { ...day, providerName: "Dr. Lucas Brandt" })).toMatch(
      /^Dr\. Lucas Brandt has no bookable hours set up\./,
    );
    expect(emptySlotsMessage("no_hours", { ...day, providerName: "Dr. Lucas Brandt" })).toBe(
      "Dr. Lucas Brandt has no bookable hours on Mon 1 Jun that fit this appointment type.",
    );
    expect(emptySlotsMessage("no_hours", day)).toBe(
      "No provider has bookable hours on Mon 1 Jun that fit this appointment type.",
    );
    expect(emptySlotsMessage("fully_booked", day)).toBe("Fully booked on Mon 1 Jun.");
    expect(emptySlotsMessage("past", day)).toBe("The bookable hours on Mon 1 Jun have already passed.");
  });

  it("finds a provider's blocks on a day, honouring weekday and dates", () => {
    const templates = [
      block(),
      block({ id: "b2", startTime: "14:00", endTime: "00:00" }),
      block({ id: "b3", weekday: 2 }),
      block({ id: "b4", effectiveFrom: "2026-07-01" }),
      block({ id: "b5", clinicianId: "clin-other" as ScheduleTemplate["clinicianId"] }),
    ];
    expect(blocksOn(templates, "clin-brandt", "2026-06-01")).toEqual([
      { startMinute: 540, endMinute: 720 },
      { startMinute: 840, endMinute: 1440 },
    ]);
    expect(blocksOn(templates, "clin-brandt", "2026-06-06")).toEqual([]);
  });
});
