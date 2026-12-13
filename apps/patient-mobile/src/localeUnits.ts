import type { UnitSystem } from "@glanis/domain";

/** Regions that measure in US customary units by default. */
const US_CUSTOMARY_REGIONS = new Set(["US", "LR", "MM"]);

/** The device locale's customary unit system, used until the patient picks one. */
export function localeUnits(locale: string): UnitSystem {
  const region = /[-_]([A-Z]{2})(?:[-_]|$)/.exec(locale)?.[1];
  return region && US_CUSTOMARY_REGIONS.has(region) ? "us-customary" : "metric";
}
