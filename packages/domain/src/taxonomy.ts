import * as Schema from "effect/Schema";
import type { Coding } from "./terminology";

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

const ACT_CODE = "http://terminology.hl7.org/CodeSystem/v3-ActCode";
const CONFIDENTIALITY = "http://terminology.hl7.org/CodeSystem/v3-Confidentiality";

/**
 * The HL7 sensitivity codes for each label, from the InformationSensitivityPolicy codes FHIR uses in
 * `meta.security`. Checked against ActCode 11.0.0: https://terminology.hl7.org/CodeSystem-v3-ActCode.html
 */
export const LABEL_SECURITY_CODINGS: Readonly<Record<SensitivityLabel, readonly Coding[]>> = {
  "mental-health": [{ system: ACT_CODE, code: "MH", display: "mental health information sensitivity" }],
  "sexual-reproductive-health": [
    { system: ACT_CODE, code: "SEX", display: "sexuality and reproductive health information sensitivity" },
  ],
  // Never HIV from the label alone: on another infection's record it would wrongly signal HIV.
  // TODO: add HIV when the record's own code is HIV-specific; label suggestions don't tell HIV from other STIs.
  "hiv-sti": [{ system: ACT_CODE, code: "STD", display: "sexually transmitted disease information sensitivity" }],
  "substance-use": [{ system: ACT_CODE, code: "SUD", display: "substance use disorder information sensitivity" }],
  // Narrower than the label: HL7 defines it for genetic disease, not carrier status or ancestry.
  genetic: [{ system: ACT_CODE, code: "GDIS", display: "genetic disease information sensitivity" }],
  "violence-abuse": [
    {
      system: ACT_CODE,
      code: "SDV",
      display: "sexual assault, abuse, or domestic violence information sensitivity",
    },
  ],
  // Internal and audit use only: a restriction must not be visible to healthcare providers (EHDS Article 8).
  "patient-restricted": [{ system: ACT_CODE, code: "PRS", display: "patient requested information sensitivity" }],
};

/**
 * FHIR `meta.security` codings for a record's labels: one confidentiality level, then the sensitivity
 * codes in label order. Any label makes the record restricted (R); otherwise it is normal (N). Very
 * restricted (V) is a case-by-case decision that labels cannot make.
 * Levels: https://terminology.hl7.org/CodeSystem-v3-Confidentiality.html
 *
 * An export to providers must withhold a `patient-restricted` record, not send it with these codings.
 */
export function securityCodings(labels: Iterable<SensitivityLabel>): Coding[] {
  const present = new Set(labels);
  return [
    present.size > 0
      ? { system: CONFIDENTIALITY, code: "R", display: "restricted" }
      : { system: CONFIDENTIALITY, code: "N", display: "normal" },
    ...SENSITIVITY_LABELS.filter((label) => present.has(label)).flatMap((label) => LABEL_SECURITY_CODINGS[label]),
  ];
}
