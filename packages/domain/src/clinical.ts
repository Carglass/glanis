import * as Schema from "effect/Schema";
import type { Interpretation, LabObservation, MedicationStatus, Quantity, RecordContent } from "./records";
import type { CategoryId } from "./taxonomy";
import { CODE_SYSTEMS, type Coding } from "./terminology";
import { unitSymbol } from "./units";

/** Categories whose entries are selected from a terminology. An entry there without `code` is uncoded. */
export const CODED_CATEGORIES: readonly CategoryId[] = ["conditions", "allergies", "medications", "procedures"];

/** The explicit No Known Allergies statement: "reviewed and none", unlike an empty allergy list. */
export const NKA_CODE = { system: CODE_SYSTEMS.snomed, code: "716186003", display: "No known allergy" } as const;

export const isNkaContent = (content: Pick<RecordContent, "code">): boolean =>
  content.code?.system === NKA_CODE.system && content.code.code === NKA_CODE.code;

/** A coded-category entry or an order recorded through the uncoded escape hatch. */
export const isUncoded = (category: CategoryId, content: Pick<RecordContent, "code" | "order">): boolean =>
  content.code === undefined && (CODED_CATEGORIES.includes(category) || content.order !== undefined);

/** A medication's reconciliation status; derived from `clinicalStatus` when no medication details were recorded. */
export const medicationStatus = (content: Pick<RecordContent, "medication" | "clinicalStatus">): MedicationStatus =>
  content.medication?.status ?? (content.clinicalStatus === "inactive" ? "stopped" : "active");

const NOT_NORMAL: readonly Interpretation[] = ["abnormal", "low", "high", "critical-low", "critical-high"];

/** An observation's flag: as recorded, else derived from a numeric value against its range. */
export function interpretationOf(o: LabObservation): Interpretation | undefined {
  if (o.interpretation) return o.interpretation;
  const range = o.referenceRange;
  if (o.value === undefined || !range) return undefined;
  if (range.low !== undefined && o.value < range.low) return "low";
  if (range.high !== undefined && o.value > range.high) return "high";
  return range.low !== undefined || range.high !== undefined ? "normal" : undefined;
}

/** A result with any observation flagged outside normal. */
export const isAbnormal = (content: Pick<RecordContent, "observations">): boolean =>
  (content.observations ?? []).some((o) => {
    const flag = interpretationOf(o);
    return flag !== undefined && NOT_NORMAL.includes(flag);
  });

/** A result with any observation the laboratory reported as critical. */
export const isCritical = (content: Pick<RecordContent, "observations">): boolean =>
  (content.observations ?? []).some((o) => o.interpretation === "critical-low" || o.interpretation === "critical-high");

/**
 * Structural problems with content for a category, as short codes: structured fields belong to one
 * category, and a medication's status agrees with its `clinicalStatus`. Empty when consistent.
 */
export function contentIssues(category: CategoryId, content: RecordContent): string[] {
  const issues: string[] = [];
  const only = (field: keyof RecordContent, allowed: CategoryId) => {
    if (content[field] !== undefined && category !== allowed) issues.push(`${field}-not-for-${category}`);
  };
  only("allergy", "allergies");
  only("medication", "medications");
  only("observations", "results");
  only("interprets", "results");
  only("imaging", "imaging");
  only("components", "vitals");
  only("performer", "procedures");
  only("onsetAt", "conditions");
  only("resolvedAt", "conditions");
  const med = content.medication;
  if (med) {
    const expected = med.status === "stopped" ? "inactive" : "active";
    if ((content.clinicalStatus ?? "active") !== expected) issues.push("medication-status-mismatch");
    if (med.status !== "stopped" && med.stoppedAt !== undefined) issues.push("medication-stopped-at-while-active");
  }
  if (content.resolvedAt !== undefined && content.clinicalStatus === "active") issues.push("resolved-while-active");
  if (content.observations?.some((o) => o.valueText !== undefined && o.valueText.trim() === ""))
    issues.push("observation-without-value");
  return issues;
}

// ── Display helpers shared by the clinician workspace and the patient app ──

const codingText = (c: Coding | undefined) => c?.display ?? c?.code;

/** The value exactly as recorded: a rounded dose or result is a different dose or result. */
export const formatQuantity = (q: Quantity): string => {
  const symbol = unitSymbol(q.unit);
  return symbol ? `${q.value} ${symbol}` : String(q.value);
};

/** e.g. `500 mg · Oral · Twice daily · as needed`. */
export function describeDosage(content: Pick<RecordContent, "medication">): string {
  const d = content.medication?.dosage;
  if (!d) return "";
  return [d.dose && formatQuantity(d.dose), codingText(d.route), codingText(d.frequency), d.asNeeded && "as needed"]
    .filter((x): x is string => typeof x === "string" && x !== "")
    .join(" · ");
}

/** e.g. `Allergy · medication · severe · Hives`. */
export function describeAllergy(content: Pick<RecordContent, "allergy">): string {
  const a = content.allergy;
  if (!a) return "";
  return [
    a.type === "allergy" ? "Allergy" : "Intolerance",
    a.category,
    a.severity,
    a.criticality === "high" ? "high criticality" : undefined,
    a.reaction,
  ]
    .filter((x): x is string => typeof x === "string" && x !== "")
    .join(" · ");
}

/** e.g. `Glucose 7.2 mmol/L (3.9–5.5) H`. */
export function describeObservation(o: LabObservation): string {
  const value =
    o.value !== undefined
      ? formatQuantity({ value: o.value, unit: o.unit ?? "" })
      : (codingText(o.valueCode) ?? o.valueText ?? "");
  const r = o.referenceRange;
  const range = r
    ? (r.text ??
      (r.low !== undefined && r.high !== undefined
        ? `${r.low}–${r.high}`
        : r.low !== undefined
          ? `≥ ${r.low}`
          : r.high !== undefined
            ? `≤ ${r.high}`
            : ""))
    : "";
  const flag = interpretationOf(o);
  const flagText = flag && flag !== "normal" ? INTERPRETATION_SYMBOLS[flag] : "";
  return [o.name, value, range && `(${range})`, flagText].filter(Boolean).join(" ");
}

export const INTERPRETATION_SYMBOLS: Readonly<Record<Interpretation, string>> = {
  normal: "N",
  abnormal: "A",
  low: "L",
  high: "H",
  "critical-low": "LL",
  "critical-high": "HH",
};

/**
 * Result release policy: when a signed laboratory result or imaging report reaches the patient. `immediate`
 * sends it on sign-off; `clinician-review` holds it until a physician releases it or the clinic's hold
 * period ends, whichever comes first, so a hold is always brief (local law such as information-blocking
 * rules may require immediate release). The policy in force at sign-off decides each version's hold.
 */
export const RESULT_RELEASE_POLICIES = ["immediate", "clinician-review"] as const;
export const ResultRelease = Schema.Literals(RESULT_RELEASE_POLICIES);
export type ResultRelease = typeof ResultRelease.Type;

/** The longest a clinic may hold a result for review, in days. */
export const RESULT_HOLD_DAYS_MAX = 14;
export const ResultHoldDays = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 1, maximum: RESULT_HOLD_DAYS_MAX }),
);

/** How long a critical result may wait for its physician before it is escalated, in minutes. */
export const CRITICAL_REVIEW_MINUTES = { minimum: 5, maximum: 24 * 60 } as const;
export const CriticalReviewMinutes = Schema.Number.check(Schema.isInt(), Schema.isBetween(CRITICAL_REVIEW_MINUTES));

/** The categories the result release policy covers. */
export const RELEASE_REVIEWED_CATEGORIES: readonly CategoryId[] = ["results", "imaging"];
