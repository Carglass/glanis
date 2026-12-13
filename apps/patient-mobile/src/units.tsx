import type { UnitSystem } from "@glanis/domain";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { localeUnits } from "./localeUnits";
import { loadUnitPreference, saveUnitPreference } from "./unitPreference";

const deviceLocale = () => Intl.DateTimeFormat().resolvedOptions().locale;

interface UnitsState {
  readonly units: UnitSystem;
  readonly setUnits: (units: UnitSystem) => void;
}

const UnitsContext = createContext<UnitsState>({ units: "metric", setUnits: () => undefined });

/** Measurements are stored metric; this is only how the app shows them. */
export function UnitsProvider({ children }: { children: ReactNode }) {
  const [units, setUnitsState] = useState<UnitSystem>(() => localeUnits(deviceLocale()));
  useEffect(() => {
    let live = true;
    void loadUnitPreference()
      .then((saved) => {
        if (live && saved) setUnitsState(saved);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  const value = useMemo(
    () => ({
      units,
      setUnits: (next: UnitSystem) => {
        setUnitsState(next);
        void saveUnitPreference(next).catch(() => undefined);
      },
    }),
    [units],
  );
  return <UnitsContext.Provider value={value}>{children}</UnitsContext.Provider>;
}

export const useUnits = () => useContext(UnitsContext);
