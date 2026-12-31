import * as Schema from "effect/Schema";
import type { ClinicianLabel } from "./taxonomy";

export const Coding = Schema.Struct({
  system: Schema.String.check(Schema.isMaxLength(200)),
  code: Schema.String.check(Schema.isMaxLength(100)),
  display: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type Coding = typeof Coding.Type;

/**
 * Code systems Glanis knows by name. The international baseline (SNOMED CT, LOINC, UCUM, WHO ICD-10
 * and ICD-11) is portable across borders; regional sets (ICD-10-CM, RxNorm, ATC) plug in per clinic.
 * Billing code sets (CPT/HCPCS, national tariffs) belong to the billing module, not here.
 */
export const CODE_SYSTEMS = {
  snomed: "http://snomed.info/sct",
  loinc: "http://loinc.org",
  ucum: "http://unitsofmeasure.org",
  icd10: "http://hl7.org/fhir/sid/icd-10",
  icd10cm: "http://hl7.org/fhir/sid/icd-10-cm",
  icd11: "http://id.who.int/icd/release/11/mms",
  rxnorm: "http://www.nlm.nih.gov/research/umls/rxnorm",
  atc: "http://www.whocc.no/atc",
  dicom: "http://dicom.nema.org/resources/ontology/DCM",
  timing: "http://terminology.hl7.org/CodeSystem/v3-GTSAbbreviation",
} as const;

export const CODE_SYSTEM_NAMES: Readonly<Record<string, string>> = {
  [CODE_SYSTEMS.snomed]: "SNOMED CT",
  [CODE_SYSTEMS.loinc]: "LOINC",
  [CODE_SYSTEMS.ucum]: "UCUM",
  [CODE_SYSTEMS.icd10]: "ICD-10",
  [CODE_SYSTEMS.icd10cm]: "ICD-10-CM",
  [CODE_SYSTEMS.icd11]: "ICD-11",
  [CODE_SYSTEMS.rxnorm]: "RxNorm",
  [CODE_SYSTEMS.atc]: "ATC",
  [CODE_SYSTEMS.dicom]: "DICOM",
  [CODE_SYSTEMS.timing]: "HL7 timing",
};

/** A short name for a code system, or the URI itself when Glanis does not know it. */
export const codeSystemName = (system: string): string => CODE_SYSTEM_NAMES[system] ?? system;

/**
 * Which regional code sets a clinic searches. Both start from the international baseline; `us` adds
 * ICD-10-CM and RxNorm, `eu` uses WHO ICD-10 and ATC, which national editions and medicinal product
 * dictionaries extend.
 */
export const TERMINOLOGY_REGIONS = ["us", "eu"] as const;
export const TerminologyRegion = Schema.Literals(TERMINOLOGY_REGIONS);
export type TerminologyRegion = typeof TerminologyRegion.Type;

/** What a terminology search looks for. `substance` is an allergen: a drug, food or environmental agent. */
export const TERMINOLOGY_DOMAINS = ["condition", "medication", "substance", "procedure", "lab"] as const;
export const TerminologyDomain = Schema.Literals(TERMINOLOGY_DOMAINS);
export type TerminologyDomain = typeof TerminologyDomain.Type;

/** The code systems one region searches for one domain, in preference order. */
export const REGION_CODE_SYSTEMS: Readonly<
  Record<TerminologyRegion, Readonly<Record<TerminologyDomain, readonly string[]>>>
> = {
  us: {
    condition: [CODE_SYSTEMS.icd10cm, CODE_SYSTEMS.snomed],
    medication: [CODE_SYSTEMS.rxnorm],
    substance: [CODE_SYSTEMS.snomed, CODE_SYSTEMS.rxnorm],
    procedure: [CODE_SYSTEMS.snomed],
    lab: [CODE_SYSTEMS.loinc],
  },
  eu: {
    condition: [CODE_SYSTEMS.icd10, CODE_SYSTEMS.snomed],
    medication: [CODE_SYSTEMS.atc],
    substance: [CODE_SYSTEMS.snomed, CODE_SYSTEMS.atc],
    procedure: [CODE_SYSTEMS.snomed],
    lab: [CODE_SYSTEMS.loinc],
  },
};

const choice = (system: string, code: string, display: string): Coding => ({ system, code, display });

/** SNOMED CT routes of administration. */
export const ROUTES: readonly Coding[] = [
  choice(CODE_SYSTEMS.snomed, "26643006", "Oral"),
  choice(CODE_SYSTEMS.snomed, "37839007", "Sublingual"),
  choice(CODE_SYSTEMS.snomed, "6064005", "Topical"),
  choice(CODE_SYSTEMS.snomed, "45890007", "Transdermal"),
  choice(CODE_SYSTEMS.snomed, "447694001", "Inhalation"),
  choice(CODE_SYSTEMS.snomed, "46713006", "Nasal"),
  choice(CODE_SYSTEMS.snomed, "54485002", "Ophthalmic"),
  choice(CODE_SYSTEMS.snomed, "10547007", "Otic"),
  choice(CODE_SYSTEMS.snomed, "34206005", "Subcutaneous"),
  choice(CODE_SYSTEMS.snomed, "78421000", "Intramuscular"),
  choice(CODE_SYSTEMS.snomed, "47625008", "Intravenous"),
  choice(CODE_SYSTEMS.snomed, "37161004", "Rectal"),
  choice(CODE_SYSTEMS.snomed, "16857009", "Vaginal"),
];

/** HL7 timing abbreviations for dose frequency. */
export const FREQUENCIES: readonly Coding[] = [
  choice(CODE_SYSTEMS.timing, "QD", "Once daily"),
  choice(CODE_SYSTEMS.timing, "BID", "Twice daily"),
  choice(CODE_SYSTEMS.timing, "TID", "Three times daily"),
  choice(CODE_SYSTEMS.timing, "QID", "Four times daily"),
  choice(CODE_SYSTEMS.timing, "AM", "Every morning"),
  choice(CODE_SYSTEMS.timing, "PM", "Every evening"),
  choice(CODE_SYSTEMS.timing, "BED", "At bedtime"),
  choice(CODE_SYSTEMS.timing, "Q4H", "Every 4 hours"),
  choice(CODE_SYSTEMS.timing, "Q6H", "Every 6 hours"),
  choice(CODE_SYSTEMS.timing, "Q8H", "Every 8 hours"),
  choice(CODE_SYSTEMS.timing, "QOD", "Every other day"),
  choice(CODE_SYSTEMS.timing, "WK", "Weekly"),
  choice(CODE_SYSTEMS.timing, "MO", "Monthly"),
];

/** UCUM units for a dose. Curly-brace units are UCUM annotations for countable dose forms. */
export const DOSE_UNITS = [
  "mg",
  "g",
  "ug",
  "mL",
  "[iU]",
  "{tablet}",
  "{capsule}",
  "{puff}",
  "{drop}",
  "{patch}",
  "{application}",
] as const;

/** DICOM modalities for imaging studies. */
export const MODALITIES: readonly Coding[] = [
  choice(CODE_SYSTEMS.dicom, "DX", "Digital radiography"),
  choice(CODE_SYSTEMS.dicom, "CT", "Computed tomography"),
  choice(CODE_SYSTEMS.dicom, "MR", "Magnetic resonance"),
  choice(CODE_SYSTEMS.dicom, "US", "Ultrasound"),
  choice(CODE_SYSTEMS.dicom, "MG", "Mammography"),
  choice(CODE_SYSTEMS.dicom, "NM", "Nuclear medicine"),
  choice(CODE_SYSTEMS.dicom, "PT", "Positron emission tomography"),
  choice(CODE_SYSTEMS.dicom, "XA", "X-ray angiography"),
  choice(CODE_SYSTEMS.dicom, "ECG", "Electrocardiography"),
];

/** A sensitivity label a coded entry suggests. A clinician decides on their own entries; outside reports get it when filed. */
export interface LabelSuggestion {
  readonly label: ClinicianLabel;
  readonly coding: Coding;
}

/** An inclusive range of ICD-10 category codes (first three characters), e.g. `["F20", "F99"]`. */
type IcdRange = readonly [string, string];

const ICD_RULES: readonly { label: ClinicianLabel; ranges: readonly IcdRange[]; exclude?: readonly IcdRange[] }[] = [
  // Tobacco use (F17) is not treated as sensitive substance use.
  { label: "substance-use", ranges: [["F10", "F19"]], exclude: [["F17", "F17"]] },
  {
    label: "mental-health",
    ranges: [
      ["F01", "F09"],
      ["F20", "F99"],
    ],
  },
  {
    label: "hiv-sti",
    ranges: [
      ["A50", "A64"],
      ["B20", "B24"],
      ["Z21", "Z21"],
      ["R75", "R75"],
    ],
  },
  {
    label: "sexual-reproductive-health",
    ranges: [
      ["O00", "O9Z"],
      ["Z30", "Z39"],
      ["N96", "N98"],
    ],
  },
  {
    label: "genetic",
    ranges: [
      ["Q90", "Q99"],
      ["Z14", "Z15"],
    ],
  },
  {
    label: "violence-abuse",
    ranges: [
      ["T74", "T74"],
      ["T76", "T76"],
      ["Y07", "Y07"],
      ["Z69", "Z69"],
    ],
  },
];

/** ATC class prefixes: antipsychotics, anxiolytics, antidepressants; addiction treatment; HIV antivirals; contraception. */
const ATC_RULES: readonly { label: ClinicianLabel; prefixes: readonly string[]; exclude?: readonly string[] }[] = [
  { label: "mental-health", prefixes: ["N05A", "N05B", "N06A"] },
  // N07BA treats nicotine dependence, which is not treated as sensitive.
  { label: "substance-use", prefixes: ["N07B"], exclude: ["N07BA"] },
  { label: "hiv-sti", prefixes: ["J05AE", "J05AF", "J05AG", "J05AJ", "J05AR"] },
  { label: "sexual-reproductive-health", prefixes: ["G03A"] },
];

/** Explicit concepts for code systems without a usable hierarchy in the bundled catalog. */
const CONCEPT_RULES: Readonly<Record<string, Readonly<Record<string, ClinicianLabel>>>> = {
  [CODE_SYSTEMS.snomed]: {
    "35489007": "mental-health", // Depressive disorder
    "197480006": "mental-health", // Anxiety disorder
    "58214004": "mental-health", // Schizophrenia
    "13746004": "mental-health", // Bipolar disorder
    "47505003": "mental-health", // Post-traumatic stress disorder
    "191736004": "mental-health", // Obsessive-compulsive disorder
    "7200002": "substance-use", // Alcoholism
    "191816009": "substance-use", // Drug dependence
    "75544000": "substance-use", // Opioid dependence
    "86406008": "hiv-sti", // HIV infection
    "105629000": "hiv-sti", // Chlamydial infection
    "15628003": "hiv-sti", // Gonorrhea
    "76272004": "hiv-sti", // Syphilis
    "77386006": "sexual-reproductive-health", // Pregnancy
    "13197004": "sexual-reproductive-health", // Contraception
    "41040004": "genetic", // Down syndrome
  },
  [CODE_SYSTEMS.rxnorm]: {
    "36437": "mental-health", // sertraline
    "4493": "mental-health", // fluoxetine
    "2556": "mental-health", // citalopram
    "321988": "mental-health", // escitalopram
    "51272": "mental-health", // quetiapine
    "6448": "mental-health", // lithium
    "6470": "mental-health", // lorazepam
    "3322": "mental-health", // diazepam
    "1819": "substance-use", // buprenorphine
    "6813": "substance-use", // methadone
    "7243": "substance-use", // naltrexone
    "276237": "hiv-sti", // emtricitabine
    "6373": "sexual-reproductive-health", // levonorgestrel
  },
  [CODE_SYSTEMS.loinc]: {
    "75622-1": "hiv-sti", // HIV 1 and 2 Ab and HIV1 p24 Ag
    "2106-3": "sexual-reproductive-health", // Choriogonadotropin (pregnancy test) in urine
  },
};

const ICD_SYSTEMS: readonly string[] = [CODE_SYSTEMS.icd10, CODE_SYSTEMS.icd10cm];
const inRange = (category: string, [low, high]: IcdRange) => category >= low && category <= high;

function labelFor(coding: Coding): ClinicianLabel | undefined {
  const code = coding.code.trim().toUpperCase();
  if (ICD_SYSTEMS.includes(coding.system)) {
    const category = code.replace(".", "").slice(0, 3);
    if (!/^[A-Z]\d[0-9A-Z]$/.test(category)) return undefined;
    return ICD_RULES.find(
      (r) => r.ranges.some((x) => inRange(category, x)) && !r.exclude?.some((x) => inRange(category, x)),
    )?.label;
  }
  if (coding.system === CODE_SYSTEMS.atc) {
    return ATC_RULES.find(
      (r) => r.prefixes.some((p) => code.startsWith(p)) && !r.exclude?.some((p) => code.startsWith(p)),
    )?.label;
  }
  // Systems and codes come from outside: "constructor" must not find an inherited property.
  const own = <T>(rules: Readonly<Record<string, T>> | undefined, key: string) =>
    rules && Object.hasOwn(rules, key) ? rules[key] : undefined;
  return own(own(CONCEPT_RULES, coding.system), coding.code.trim());
}

/** Sensitivity labels suggested by codes, one per label and coding, in input order. */
export function suggestLabels(codings: readonly (Coding | undefined)[]): LabelSuggestion[] {
  const out: LabelSuggestion[] = [];
  for (const coding of codings) {
    if (!coding) continue;
    const label = labelFor(coding);
    if (label && !out.some((s) => s.label === label && s.coding.code === coding.code)) out.push({ label, coding });
  }
  return out;
}

/** Suggested labels not yet chosen. */
export function unappliedSuggestions(
  codings: readonly (Coding | undefined)[],
  chosen: readonly ClinicianLabel[],
): LabelSuggestion[] {
  return suggestLabels(codings).filter((s) => !chosen.includes(s.label));
}
