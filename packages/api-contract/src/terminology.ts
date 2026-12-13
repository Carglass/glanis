import { IsoDateTime, TerminologyDomain, TerminologyRegion, UnitSystem } from "@glanis/domain";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import { DomainErrors } from "./errors";

/**
 * Coded entry (docs/intent/structured-clinical-record.md): fast terminology search over the code
 * systems of the clinic's region, and the clinic's clinical settings (region and unit system).
 */

/** How a clinic codes and measures. Every staff member reads it; only an admin changes it. */
export const ClinicalSettings = Schema.Struct({
  terminologyRegion: TerminologyRegion,
  unitSystem: UnitSystem,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type ClinicalSettings = typeof ClinicalSettings.Type;

export const ClinicalSettingsInput = Schema.Struct({
  terminologyRegion: TerminologyRegion,
  unitSystem: UnitSystem,
});
export type ClinicalSettingsInput = typeof ClinicalSettingsInput.Type;

export const DEFAULT_CLINICAL_SETTINGS: ClinicalSettings = {
  terminologyRegion: "eu",
  unitSystem: "metric",
  updatedAt: null,
};

/** One concept a search found, ready to store as a `Coding`. */
export const Concept = Schema.Struct({
  system: Schema.String,
  code: Schema.String,
  display: Schema.String,
  /** For allergens: the allergy category it suggests. */
  allergenCategory: Schema.optionalKey(Schema.Literals(["medication", "food", "environment", "biologic"])),
  /** For laboratory tests: the usual UCUM unit. */
  unit: Schema.optionalKey(Schema.String),
});
export type Concept = typeof Concept.Type;

export const TERMINOLOGY_QUERY_MAX = 100;
/** A search answers at most this many concepts, best first. */
export const TERMINOLOGY_RESULTS_MAX = 25;

export class TerminologyApi extends HttpApiGroup.make("terminology")
  .add(
    HttpApiEndpoint.get("search", "/terminology/:domain", {
      params: { domain: TerminologyDomain },
      query: { q: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(TERMINOLOGY_QUERY_MAX)) },
      success: Schema.Struct({ concepts: Schema.Array(Concept) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("clinicalSettings", "/clinical-settings", {
      success: ClinicalSettings,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("putClinicalSettings", "/clinical-settings", {
      payload: ClinicalSettingsInput,
      success: ClinicalSettings,
      error: DomainErrors,
    }),
  ) {}
