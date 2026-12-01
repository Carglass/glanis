/**
 * Health Data Category Taxonomy and Sensitivity Labels (ADR-0004).
 * Versioned data with stable IDs; display names can be localized separately.
 */
export const TAXONOMY_VERSION = '1.0.0' as const;

export const CATEGORY_IDS = [
  'allergies',
  'conditions',
  'medications',
  'immunizations',
  'procedures',
  'results',
  'imaging',
  'vitals',
  'devices',
  'pregnancy',
  'social',
  'functional',
  'care-plan',
  'advance-directives',
  'encounters',
] as const;

export type CategoryId = (typeof CATEGORY_IDS)[number];

export interface CategoryDefinition {
  id: CategoryId;
  defaultLabel: string;
  description: string;
  ipsSection: string | null;
  discoverableByDefault: boolean;
  safetyCritical: boolean;
}

export const CATEGORY_DEFINITIONS: Record<CategoryId, CategoryDefinition> = {
  allergies: {
    id: 'allergies',
    defaultLabel: 'Allergies',
    description: 'Allergies and intolerances',
    ipsSection: 'Allergies and Intolerances',
    discoverableByDefault: true,
    safetyCritical: true,
  },
  conditions: {
    id: 'conditions',
    defaultLabel: 'Conditions',
    description: 'Problems and diagnoses (active, resolved, inactive)',
    ipsSection: 'Problem List / History of Past Illness',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  medications: {
    id: 'medications',
    defaultLabel: 'Medications',
    description: 'Medication statements and prescriptions',
    ipsSection: 'Medication Summary',
    discoverableByDefault: true,
    safetyCritical: true,
  },
  immunizations: {
    id: 'immunizations',
    defaultLabel: 'Immunizations',
    description: 'Vaccinations',
    ipsSection: 'Immunizations',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  procedures: {
    id: 'procedures',
    defaultLabel: 'Procedures',
    description: 'Procedures and surgery',
    ipsSection: 'History of Procedures',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  results: {
    id: 'results',
    defaultLabel: 'Lab Results',
    description: 'Laboratory results',
    ipsSection: 'Results',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  imaging: {
    id: 'imaging',
    defaultLabel: 'Imaging',
    description: 'Imaging studies and reports',
    ipsSection: 'Results (imaging subsection)',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  vitals: {
    id: 'vitals',
    defaultLabel: 'Vitals',
    description: 'Vital signs and measurements',
    ipsSection: 'Vital Signs',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  devices: {
    id: 'devices',
    defaultLabel: 'Medical Devices',
    description: 'Implants and medical devices',
    ipsSection: 'Medical Devices',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  pregnancy: {
    id: 'pregnancy',
    defaultLabel: 'Pregnancy',
    description: 'Pregnancy status and history',
    ipsSection: 'Pregnancy',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  social: {
    id: 'social',
    defaultLabel: 'Social History',
    description: 'Social history and lifestyle',
    ipsSection: 'Social History',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  functional: {
    id: 'functional',
    defaultLabel: 'Functional Status',
    description: 'Functional status and disabilities',
    ipsSection: 'Functional Status',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  'care-plan': {
    id: 'care-plan',
    defaultLabel: 'Care Plan',
    description: 'Care plans and recommendations',
    ipsSection: 'Plan of Care',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  'advance-directives': {
    id: 'advance-directives',
    defaultLabel: 'Advance Directives',
    description: 'Advance directives',
    ipsSection: 'Advance Directives',
    discoverableByDefault: true,
    safetyCritical: false,
  },
  encounters: {
    id: 'encounters',
    defaultLabel: 'Encounter Notes',
    description: 'Free-text encounter and clinical notes',
    ipsSection: null,
    discoverableByDefault: false,
    safetyCritical: false,
  },
};

export const SENSITIVITY_LABELS = [
  'mental-health',
  'sexual-reproductive-health',
  'hiv-sti',
  'substance-use',
  'genetic',
  'violence-abuse',
] as const;

export type SensitivityLabel = (typeof SENSITIVITY_LABELS)[number];

/**
 * Per-record exclusion that only the patient can apply (ADR-0004 §4).
 * Never covered by Grant.includeSensitive.
 */
export const PATIENT_RESTRICTED = 'patient-restricted' as const;
export type PatientRestrictedFlag = typeof PATIENT_RESTRICTED;

export const SENSITIVITY_LABEL_DEFINITIONS: Record<
  SensitivityLabel,
  { id: SensitivityLabel; defaultLabel: string }
> = {
  'mental-health': { id: 'mental-health', defaultLabel: 'Mental Health' },
  'sexual-reproductive-health': {
    id: 'sexual-reproductive-health',
    defaultLabel: 'Sexual & Reproductive Health',
  },
  'hiv-sti': { id: 'hiv-sti', defaultLabel: 'HIV / STI' },
  'substance-use': { id: 'substance-use', defaultLabel: 'Substance Use' },
  genetic: { id: 'genetic', defaultLabel: 'Genetic' },
  'violence-abuse': { id: 'violence-abuse', defaultLabel: 'Violence / Abuse' },
};

export function isCategoryId(value: string): value is CategoryId {
  return (CATEGORY_IDS as readonly string[]).includes(value);
}

export function isSensitivityLabel(value: string): value is SensitivityLabel {
  return (SENSITIVITY_LABELS as readonly string[]).includes(value);
}

/**
 * ADR-0004 §4: `pregnancy` records get `sexual-reproductive-health` automatically.
 */
export function automaticClinicianLabels(category: CategoryId): SensitivityLabel[] {
  if (category === 'pregnancy') {
    return ['sexual-reproductive-health'];
  }
  return [];
}

/**
 * Normalizes and deduplicates sensitivity labels, adding automatic category labels.
 */
export function normalizeClinicianLabels(
  category: CategoryId,
  labels: readonly SensitivityLabel[],
): SensitivityLabel[] {
  const set = new Set<SensitivityLabel>(labels);
  for (const auto of automaticClinicianLabels(category)) {
    set.add(auto);
  }
  return Array.from(set).sort();
}
