import { type ClinicalSettings, DEFAULT_CLINICAL_SETTINGS } from "@glanis/api-contract";
import type { UnitSystem } from "@glanis/domain";
import { useQuery } from "@tanstack/react-query";
import { call } from "../api/runtime";

export const clinicalSettingsKey = ["clinical-settings"] as const;

/** The clinic's terminology region and unit system. Changes rarely: cached for the session. */
export function useClinicalSettings() {
  return useQuery({
    queryKey: clinicalSettingsKey,
    queryFn: (): Promise<ClinicalSettings> => call((api) => api.terminology.clinicalSettings()),
    staleTime: 5 * 60_000,
  });
}

/** The unit system measurements display and are entered in; metric until the settings load. */
export function useUnits(): UnitSystem {
  return useClinicalSettings().data?.unitSystem ?? DEFAULT_CLINICAL_SETTINGS.unitSystem;
}
