import { type ClinicalSettings, type ClinicalSettingsInput, DEFAULT_CLINICAL_SETTINGS } from "@glanis/api-contract";
import {
  CRITICAL_REVIEW_MINUTES,
  IMAGING_HOLD_DAYS_MAX,
  IMAGING_RELEASE_POLICIES,
  type ImagingRelease,
  TERMINOLOGY_REGIONS,
  type TerminologyRegion,
  UNIT_SYSTEMS,
  type UnitSystem,
} from "@glanis/domain";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { useUnsavedGuard } from "../workspace/useTypedGuard";
import { clinicalSettingsKey, useClinicalSettings } from "./settings";

const REGIONS: Record<TerminologyRegion, string> = {
  eu: "EU and international: ICD-10 (WHO), SNOMED CT, ATC",
  us: "United States: ICD-10-CM, SNOMED CT, RxNorm",
};

const UNITS: Record<UnitSystem, string> = {
  metric: "Metric (°C, cm, kg)",
  "us-customary": "US customary (°F, in, lb)",
};

const RELEASE: Record<ImagingRelease, string> = {
  immediate: "Immediately on sign-off",
  "clinician-review": "After physician review",
};

const fields = (s: ClinicalSettings): ClinicalSettingsInput => ({
  terminologyRegion: s.terminologyRegion,
  unitSystem: s.unitSystem,
  imagingRelease: s.imagingRelease,
  imagingHoldDays: s.imagingHoldDays,
  criticalReviewMinutes: s.criticalReviewMinutes,
});

/**
 * The clinic's terminology region (which code sets coded entry searches), the unit system
 * measurements are entered and shown in (stored values stay canonical metric), and when
 * imaging reports release to the patient.
 */
export function ClinicalSettingsCard() {
  const qc = useQueryClient();
  const settings = useClinicalSettings();
  // What was changed here. Until then the form follows the saved settings, also when newer ones load.
  const [edited, setDraft] = useState<ClinicalSettingsInput | null>(null);
  const saved = settings.data ? fields(settings.data) : null;
  const draft = edited ?? saved;
  const save = useMutation({
    mutationFn: (input: ClinicalSettingsInput) =>
      call((api) => api.terminology.putClinicalSettings({ payload: input })),
    onSuccess: async (saved: ClinicalSettings) => {
      // A read started before the save would put the old values back.
      await qc.cancelQueries({ queryKey: clinicalSettingsKey });
      qc.setQueryData(clinicalSettingsKey, saved);
      setDraft(null);
      void qc.invalidateQueries({ queryKey: ["terminology"] });
    },
  });
  const unchanged =
    !draft || !saved || (Object.keys(draft) as (keyof ClinicalSettingsInput)[]).every((k) => draft[k] === saved[k]);
  useUnsavedGuard(!unchanged);
  const validHold =
    draft !== null &&
    Number.isInteger(draft.imagingHoldDays) &&
    draft.imagingHoldDays >= 1 &&
    draft.imagingHoldDays <= IMAGING_HOLD_DAYS_MAX;
  const { minimum, maximum } = CRITICAL_REVIEW_MINUTES;
  const validLimit =
    draft !== null &&
    Number.isInteger(draft.criticalReviewMinutes) &&
    draft.criticalReviewMinutes >= minimum &&
    draft.criticalReviewMinutes <= maximum;
  return (
    <section className="card stack" aria-labelledby="clinical-settings">
      <h1 id="clinical-settings">Clinical coding and units</h1>
      <p className="muted">
        The region chooses the code sets clinicians search. Measurements are stored in metric at full precision and only
        converted for entry and display. Laboratory results reach the patient at once, unless a physician holds one for
        a reason recorded on the chart. Imaging reports either do the same when they are signed, or wait for a physician
        to release them, for at most the hold period. Check what local law allows.
      </p>
      {settings.error && <p role="alert">{classify(settings.error).message}</p>}
      {draft && (
        <fieldset className="bare" disabled={save.isPending}>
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
            <label>
              Release imaging reports to the patient
              <select
                value={draft.imagingRelease}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    imagingRelease: e.target.value as ImagingRelease,
                    // The hold period is saved under either policy; never keep a blank one behind a hidden field.
                    imagingHoldDays: validHold
                      ? draft.imagingHoldDays
                      : (saved?.imagingHoldDays ?? DEFAULT_CLINICAL_SETTINGS.imagingHoldDays),
                  })
                }
              >
                {IMAGING_RELEASE_POLICIES.map((r) => (
                  <option key={r} value={r}>
                    {RELEASE[r]}
                  </option>
                ))}
              </select>
            </label>
            {draft.imagingRelease === "clinician-review" && (
              <label>
                Release automatically after (days)
                <input
                  type="number"
                  min={1}
                  max={IMAGING_HOLD_DAYS_MAX}
                  step={1}
                  value={Number.isNaN(draft.imagingHoldDays) ? "" : draft.imagingHoldDays}
                  aria-invalid={!validHold || undefined}
                  onChange={(e) => setDraft({ ...draft, imagingHoldDays: e.target.valueAsNumber })}
                />
              </label>
            )}
            <label>
              Escalate an unreviewed critical result to every physician after (minutes)
              <input
                type="number"
                min={minimum}
                max={maximum}
                step={1}
                value={Number.isNaN(draft.criticalReviewMinutes) ? "" : draft.criticalReviewMinutes}
                aria-invalid={!validLimit || undefined}
                onChange={(e) => setDraft({ ...draft, criticalReviewMinutes: e.target.valueAsNumber })}
              />
            </label>
            <div className="row-actions">
              <button type="submit" className="primary" disabled={unchanged || !validHold || !validLimit}>
                {save.isPending ? "Saving…" : "Save clinical settings"}
              </button>
            </div>
            {save.isSuccess && unchanged && <p role="status">Saved.</p>}
            {save.error && <p role="alert">{classify(save.error).message}</p>}
          </form>
        </fieldset>
      )}
    </section>
  );
}
