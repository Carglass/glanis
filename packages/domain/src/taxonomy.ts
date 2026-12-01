/**
 * Health data category taxonomy and sensitivity labels (ADR-0004).
 * IDs are stable; display names are localized separately.
 */
export const TAXONOMY_VERSION = "1.0.0";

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
export type CategoryId = (typeof CATEGORY_IDS)[number];

export interface CategoryDefinition {
  id: CategoryId;
  /** Default English display name; localization adapters may override. */
  displayName: string;
  /** IPS section the category projects into, or null when Glanis-native. */
  ipsSection: string | null;
  /** Default discovery setting only; never consulted by grant evaluation (ADR-0004 §1). */
  discoverableByDefault: boolean;
  /** Labels applied automatically at sign-off (ADR-0004 §4). */
  automaticLabels: readonly SensitivityLabel[];
  /** A missing record here is a patient-safety risk (ADR-0003 §5). */
  safetyCritical: boolean;
}

export const CLINICIAN_LABELS = [
  "mental-health",
  "sexual-reproductive-health",
  "hiv-sti",
  "substance-use",
  "genetic",
  "violence-abuse",
] as const;
export type ClinicianLabel = (typeof CLINICIAN_LABELS)[number];

/** `patient-restricted` is a per-record exclusion only the patient can apply. */
export const PATIENT_RESTRICTED = "patient-restricted" as const;
export type SensitivityLabel = ClinicianLabel | typeof PATIENT_RESTRICTED;
export const SENSITIVITY_LABELS: readonly SensitivityLabel[] = [...CLINICIAN_LABELS, PATIENT_RESTRICTED];

const def = (
  id: CategoryId,
  displayName: string,
  ipsSection: string | null,
  extra: Partial<Pick<CategoryDefinition, "discoverableByDefault" | "automaticLabels" | "safetyCritical">> = {},
): CategoryDefinition => ({
  id,
  displayName,
  ipsSection,
  discoverableByDefault: extra.discoverableByDefault ?? true,
  automaticLabels: extra.automaticLabels ?? [],
  safetyCritical: extra.safetyCritical ?? false,
});

export const CATEGORIES: Readonly<Record<CategoryId, CategoryDefinition>> = {
  allergies: def("allergies", "Allergies and intolerances", "Allergies and Intolerances", { safetyCritical: true }),
  conditions: def("conditions", "Conditions", "Problem List / History of Past Illness"),
  medications: def("medications", "Medications", "Medication Summary", { safetyCritical: true }),
  immunizations: def("immunizations", "Immunizations", "Immunizations"),
  procedures: def("procedures", "Procedures", "History of Procedures"),
  results: def("results", "Laboratory results", "Results"),
  imaging: def("imaging", "Imaging", "Results (imaging subsection)"),
  vitals: def("vitals", "Vital signs", "Vital Signs"),
  devices: def("devices", "Implants and devices", "Medical Devices"),
  pregnancy: def("pregnancy", "Pregnancy", "Pregnancy", { automaticLabels: ["sexual-reproductive-health"] }),
  social: def("social", "Social history", "Social History"),
  functional: def("functional", "Functional status", "Functional Status"),
  "care-plan": def("care-plan", "Care plan", "Plan of Care"),
  "advance-directives": def("advance-directives", "Advance directives", "Advance Directives"),
  encounters: def("encounters", "Encounter notes", null, { discoverableByDefault: false }),
};

export function isCategoryId(value: unknown): value is CategoryId {
  return typeof value === "string" && (CATEGORY_IDS as readonly string[]).includes(value);
}

export function isClinicianLabel(value: unknown): value is ClinicianLabel {
  return typeof value === "string" && (CLINICIAN_LABELS as readonly string[]).includes(value);
}

/** Clinician labels for a new record: chosen labels plus the category's automatic ones, de-duplicated and sorted. */
export function labelsAtSignOff(category: CategoryId, chosen: readonly ClinicianLabel[]): ClinicianLabel[] {
  const all = new Set<ClinicianLabel>([...chosen, ...(CATEGORIES[category].automaticLabels as ClinicianLabel[])]);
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
