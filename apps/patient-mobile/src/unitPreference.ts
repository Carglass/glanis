import type { UnitSystem } from "@glanis/domain";
import * as SecureStore from "expo-secure-store";

const KEY = "glanis.unit-system";

/** The patient's chosen unit system on this device, or `null` before they choose one. Not health data. */
export async function loadUnitPreference(): Promise<UnitSystem | null> {
  const value = await SecureStore.getItemAsync(KEY);
  return value === "metric" || value === "us-customary" ? value : null;
}

export async function saveUnitPreference(units: UnitSystem): Promise<void> {
  await SecureStore.setItemAsync(KEY, units);
}
