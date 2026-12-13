import type { ClinicalSettings } from "@glanis/api-contract";
import { TERMINOLOGY_REGIONS, type TerminologyRegion, UNIT_SYSTEMS, type UnitSystem } from "@glanis/domain";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { call, classify } from "../api/runtime";
import { clinicalSettingsKey, useClinicalSettings } from "./settings";

const REGIONS: Record<TerminologyRegion, string> = {
  eu: "EU and international: ICD-10 (WHO), SNOMED CT, ATC",
  us: "United States: ICD-10-CM, SNOMED CT, RxNorm",
};

const UNITS: Record<UnitSystem, string> = {
  metric: "Metric (°C, cm, kg)",
  "us-customary": "US customary (°F, in, lb)",
};

/**
 * The clinic's terminology region (which code sets coded entry searches) and the unit system
 * measurements are entered and shown in. Stored values never change: they stay canonical metric.
 */
export function ClinicalSettingsCard() {
  const qc = useQueryClient();
  const settings = useClinicalSettings();
  const [draft, setDraft] = useState<{ terminologyRegion: TerminologyRegion; unitSystem: UnitSystem } | null>(null);
  useEffect(() => {
    if (settings.data && draft === null)
      setDraft({ terminologyRegion: settings.data.terminologyRegion, unitSystem: settings.data.unitSystem });
  }, [settings.data, draft]);
  const save = useMutation({
    mutationFn: (input: NonNullable<typeof draft>) =>
      call((api) => api.terminology.putClinicalSettings({ payload: input })),
    onSuccess: (saved: ClinicalSettings) => {
      qc.setQueryData(clinicalSettingsKey, saved);
      void qc.invalidateQueries({ queryKey: ["terminology"] });
    },
  });
  const unchanged =
    !draft ||
    !settings.data ||
    (draft.terminologyRegion === settings.data.terminologyRegion && draft.unitSystem === settings.data.unitSystem);
  return (
    <section className="card stack" aria-labelledby="clinical-settings">
      <h2 id="clinical-settings">Clinical coding and units</h2>
      <p className="muted">
        The region chooses the code sets clinicians search. Measurements are stored in metric at full precision and only
        converted for entry and display.
      </p>
      {settings.error && <p role="alert">{classify(settings.error).message}</p>}
      {draft && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(draft);
          }}
        >
          <label>
            Terminology region
            <select
              value={draft.terminologyRegion}
              onChange={(e) => setDraft({ ...draft, terminologyRegion: e.target.value as TerminologyRegion })}
            >
              {TERMINOLOGY_REGIONS.map((r) => (
                <option key={r} value={r}>
                  {REGIONS[r]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Unit system
            <select
              value={draft.unitSystem}
              onChange={(e) => setDraft({ ...draft, unitSystem: e.target.value as UnitSystem })}
            >
              {UNIT_SYSTEMS.map((u) => (
                <option key={u} value={u}>
                  {UNITS[u]}
                </option>
              ))}
            </select>
          </label>
          <div className="row-actions">
            <button type="submit" className="primary" disabled={unchanged || save.isPending}>
              {save.isPending ? "Saving…" : "Save clinical settings"}
            </button>
          </div>
          {save.isSuccess && unchanged && <p role="status">Saved.</p>}
          {save.error && <p role="alert">{classify(save.error).message}</p>}
        </form>
      )}
    </section>
  );
}
