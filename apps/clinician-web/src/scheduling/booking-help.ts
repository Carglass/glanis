import type { AppointmentType, Provider, ScheduleTemplate, SlotsEmptyReason } from "@glanis/api-contract";
import { weekdayOf } from "./time";

/**
 * Plain-language help for the front desk when booking cannot go ahead: what is missing from the
 * clinic's setup, and why a day shows no open times. Pure, so the wording is unit-tested.
 */

export const ADMIN_HINT = "A practice administrator sets this up under Scheduling.";

export interface BookingReadiness {
  /** At least one active appointment type, a physician, and bookable hours for one of them. */
  readonly canBook: boolean;
  /** An active appointment type and a physician (walk-ins need no bookable hours). */
  readonly canWalkIn: boolean;
  /** What is missing, in setup order. Empty when booking is ready. */
  readonly missing: readonly string[];
}

export function bookingReadiness(input: {
  readonly types: readonly AppointmentType[];
  readonly providers: readonly Provider[];
  readonly templates: readonly ScheduleTemplate[];
}): BookingReadiness {
  const hasTypes = input.types.some((t) => t.active);
  const hasProviders = input.providers.length > 0;
  const providerIds = new Set(input.providers.map((p) => p.id as string));
  const hasHours = input.templates.some((t) => providerIds.has(t.clinicianId));
  const missing = [
    ...(hasTypes ? [] : ["no appointment types"]),
    ...(hasProviders ? [] : ["no physicians"]),
    ...(hasProviders && !hasHours ? ["no bookable hours"] : []),
  ];
  return { canBook: hasTypes && hasProviders && hasHours, canWalkIn: hasTypes && hasProviders, missing };
}

/** Why `day` shows no open times, for one provider (`providerName`) or any. */
export function emptySlotsMessage(
  reason: SlotsEmptyReason | null,
  input: { readonly dayLabel: string; readonly providerName?: string | undefined },
): string {
  const who = input.providerName;
  switch (reason) {
    case "no_providers":
      return `No physician can be booked. ${ADMIN_HINT}`;
    case "no_schedule":
      return `${who ? `${who} has no bookable hours` : "No bookable hours are"} set up. ${ADMIN_HINT}`;
    case "no_hours":
      return who
        ? `${who} has no bookable hours on ${input.dayLabel} that fit this appointment type.`
        : `No provider has bookable hours on ${input.dayLabel} that fit this appointment type.`;
    case "past":
      return `The bookable hours on ${input.dayLabel} have already passed.`;
    case "fully_booked":
      return `Fully booked on ${input.dayLabel}${who ? ` for ${who}` : ""}.`;
    case "beyond_horizon":
      return `${input.dayLabel} is too far ahead to book.`;
    case null:
      return `No open times on ${input.dayLabel}.`;
  }
}

/** One provider's bookable blocks on `day`, in minutes since the clinic's local midnight. */
export function blocksOn(
  templates: readonly ScheduleTemplate[],
  clinicianId: string,
  day: string,
): { readonly startMinute: number; readonly endMinute: number }[] {
  const weekday = weekdayOf(day);
  const minute = (time: string) => {
    const [h, m] = time.split(":").map(Number) as [number, number];
    return h * 60 + m;
  };
  return templates
    .filter(
      (t) =>
        t.clinicianId === clinicianId &&
        t.weekday === weekday &&
        t.effectiveFrom <= day &&
        (t.effectiveTo === null || day <= t.effectiveTo),
    )
    .map((t) => ({ startMinute: minute(t.startTime), endMinute: minute(t.endTime) || 1440 }))
    .sort((a, b) => a.startMinute - b.startMinute);
}
