import type { Grant } from "./consent";
import type { OrganizationId } from "./primitives";
import {
  CATEGORIES,
  CATEGORY_IDS,
  type CategoryId,
  type ClinicianLabel,
  PATIENT_RESTRICTED,
  type SensitivityLabel,
} from "./taxonomy";

/** What discovery and approval screens need to know about one record the patient holds. */
export interface HeldRecordSummary {
  organizationId: OrganizationId;
  category: CategoryId;
  /** Effective labels: clinician labels, label assertions and patient restrictions. */
  labels: ReadonlySet<SensitivityLabel> | readonly SensitivityLabel[];
}

export interface DiscoveryPreferences {
  /** Categories the patient chose to show even though they are hidden by default. */
  include: readonly CategoryId[];
  /** Categories the patient chose to hide. */
  exclude: readonly CategoryId[];
}

const labelCount = (r: HeldRecordSummary) =>
  Array.isArray(r.labels) ? r.labels.length : (r.labels as Set<string>).size;

/**
 * Categories the patient holds records in, authored by organizations other
 * than `recipient`, with whether each would appear by default (ADR-0004 §4).
 */
export function discoverableCategories(
  records: readonly HeldRecordSummary[],
  recipient: OrganizationId,
): { category: CategoryId; shownByDefault: boolean }[] {
  const elsewhere = records.filter((r) => r.organizationId !== recipient);
  return CATEGORY_IDS.filter((c) => elsewhere.some((r) => r.category === c)).map((category) => {
    const inCategory = elsewhere.filter((r) => r.category === category);
    const shownByDefault = CATEGORIES[category].discoverableByDefault && inCategory.some((r) => labelCount(r) === 0);
    return { category, shownByDefault };
  });
}

/** The manifest's category list for `recipient` after applying the patient's preferences. */
export function manifestCategories(
  records: readonly HeldRecordSummary[],
  recipient: OrganizationId,
  prefs: DiscoveryPreferences = { include: [], exclude: [] },
): CategoryId[] {
  return discoverableCategories(records, recipient)
    .filter(({ category, shownByDefault }) =>
      prefs.exclude.includes(category) ? false : shownByDefault || prefs.include.includes(category),
    )
    .map(({ category }) => category);
}

export type WithheldWarning =
  | { kind: "records-withheld"; category: CategoryId; count: number }
  | { kind: "category-not-shared"; category: CategoryId; because: CategoryId };

/**
 * Warnings for the approval screen (ADR-0003 §5, ADR-0004 §4): records in
 * granted categories that sensitivity or restrictions keep out, and hidden
 * pregnancy when medications are shared.
 */
export function withheldWarnings(
  draft: Pick<Grant, "categories" | "includeSensitive" | "grantee">,
  records: readonly HeldRecordSummary[],
): WithheldWarning[] {
  const elsewhere = records.filter((r) => r.organizationId !== draft.grantee.organizationId);
  const warnings: WithheldWarning[] = [];
  for (const category of draft.categories) {
    const count = elsewhere.filter((r) => {
      if (r.category !== category) return false;
      const labels = [...(r.labels as Iterable<SensitivityLabel>)];
      return labels.some((l) => l === PATIENT_RESTRICTED || !draft.includeSensitive.includes(l as ClinicianLabel));
    }).length;
    if (count > 0) warnings.push({ kind: "records-withheld", category, count });
  }
  const holdsPregnancy = elsewhere.some((r) => r.category === "pregnancy");
  if (draft.categories.includes("medications") && !draft.categories.includes("pregnancy") && holdsPregnancy) {
    warnings.push({ kind: "category-not-shared", category: "pregnancy", because: "medications" });
  }
  return warnings;
}

/** Categories pre-selected when answering a request: never `encounters` (ADR-0003 §5). */
export function preselectedCategories(requested: readonly CategoryId[]): CategoryId[] {
  return requested.filter((c) => c !== "encounters");
}
