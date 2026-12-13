import type { UnitSystem } from "@glanis/domain";

const KEY = "glanis.unit-system";

/** The patient's chosen unit system in this browser, or `null` before they choose one. Not health data. */
export async function loadUnitPreference(): Promise<UnitSystem | null> {
  const value = globalThis.localStorage?.getItem(KEY);
  return value === "metric" || value === "us-customary" ? value : null;
}

export async function saveUnitPreference(units: UnitSystem): Promise<void> {
  globalThis.localStorage?.setItem(KEY, units);
}
