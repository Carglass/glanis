import * as Schema from "effect/Schema";

/**
 * Health data category taxonomy and sensitivity labels.
 * IDs are stable; display names are localized separately.
 */
export const TAXONOMY_VERSION = "1.0.0";
/** A taxonomy version string carried in signed objects. */
export const TaxonomyVersion = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32));

export const CATEGORY_IDS = [
  "allergies",
  "conditions",
  "medications",
  "immunizations",
  "procedures",
  "results",
  "imaging",
  "vitals",
  "devices",
  "pregnancy",
  "social",
  "functional",
  "care-plan",
  "advance-directives",
  "encounters",
] as const;
export const CategoryId = Schema.Literals(CATEGORY_IDS);
export type CategoryId = typeof CategoryId.Type;

export interface CategoryDefinition {
  id: CategoryId;
  /** Default English display name; localization adapters may override. */
  displayName: string;
  /** Default discovery setting only; never consulted by grant evaluation. */
  discoverableByDefault: boolean;
  /** Labels applied automatically at sign-off. */
  automaticLabels: readonly ClinicianLabel[];
}

export const CLINICIAN_LABELS = [
  "mental-health",
  "sexual-reproductive-health",
  "hiv-sti",
  "substance-use",
  "genetic",
  "violence-abuse",
] as const;
export const ClinicianLabel = Schema.Literals(CLINICIAN_LABELS);
export type ClinicianLabel = typeof ClinicianLabel.Type;

/** `patient-restricted` is a per-record exclusion only the patient can apply. */
export const PATIENT_RESTRICTED = "patient-restricted" as const;
export const SENSITIVITY_LABELS = [...CLINICIAN_LABELS, PATIENT_RESTRICTED] as const;
export const SensitivityLabel = Schema.Literals(SENSITIVITY_LABELS);
export type SensitivityLabel = typeof SensitivityLabel.Type;

const def = (
  id: CategoryId,
  displayName: string,
  extra: Partial<Pick<CategoryDefinition, "discoverableByDefault" | "automaticLabels">> = {},
): CategoryDefinition => ({
  id,
  displayName,
  discoverableByDefault: extra.discoverableByDefault ?? true,
  automaticLabels: extra.automaticLabels ?? [],
});

export const CATEGORIES: Readonly<Record<CategoryId, CategoryDefinition>> = {
  allergies: def("allergies", "Allergies and intolerances"),
  conditions: def("conditions", "Conditions"),
  medications: def("medications", "Medications"),
  immunizations: def("immunizations", "Immunizations"),
  procedures: def("procedures", "Procedures"),
  results: def("results", "Laboratory results"),
  imaging: def("imaging", "Imaging"),
  vitals: def("vitals", "Vital signs"),
  devices: def("devices", "Implants and devices"),
  pregnancy: def("pregnancy", "Pregnancy", { automaticLabels: ["sexual-reproductive-health"] }),
  social: def("social", "Social history"),
  functional: def("functional", "Functional status"),
  "care-plan": def("care-plan", "Care plan"),
  "advance-directives": def("advance-directives", "Advance directives"),
  encounters: def("encounters", "Encounter notes", { discoverableByDefault: false }),
};

/** Clinician labels for a new record: chosen labels plus the category's automatic ones, de-duplicated and sorted. */
export function labelsAtSignOff(category: CategoryId, chosen: readonly ClinicianLabel[]): ClinicianLabel[] {
  const all = new Set<ClinicianLabel>([...chosen, ...CATEGORIES[category].automaticLabels]);
  return [...all].sort();
}

/** Default English display names; localization adapters may override. */
export const LABEL_DISPLAY_NAMES: Readonly<Record<SensitivityLabel, string>> = {
  "mental-health": "Mental health",
  "sexual-reproductive-health": "Sexual & reproductive health",
  "hiv-sti": "HIV / STI",
  "substance-use": "Substance use",
  genetic: "Genetic",
  "violence-abuse": "Violence / abuse",
  "patient-restricted": "Restricted by you",
};
