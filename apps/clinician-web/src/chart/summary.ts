import type { Chart, ReceivedSummary } from "@glanis/api-contract";
import type { CategoryId } from "@glanis/domain";

/** Pure rules behind the chart's summary and record views. */

export const superseded = (records: Chart["records"]) => new Set(records.map((r) => r.header.body.previousVersionId));
export const inError = (statuses: Chart["recordStatuses"]) =>
  new Set(statuses.filter((s) => s.status === "entered-in-error").map((s) => s.versionId));

/** Current, valid entries: no superseded version and nothing marked entered in error. */
export function currentRecords(records: Chart["records"], statuses: Chart["recordStatuses"]): Chart["records"] {
  const previous = superseded(records);
  const errors = inError(statuses);
  return records.filter((r) => !previous.has(r.header.body.versionId) && !errors.has(r.header.body.versionId));
}

/** Categories the patient's manifest says other clinics hold, beyond what an active grant or pending request covers. */
export function uncoveredCategories(chart: Chart, now: number): CategoryId[] {
  const covered = new Set<CategoryId>([
    ...chart.grants.filter((g) => g.status === "active" && Date.parse(g.expiresAt) > now).flatMap((g) => g.categories),
    ...chart.requests.filter((r) => r.status === "pending").flatMap((r) => r.categories),
  ]);
  return (chart.manifest?.categories ?? []).filter((c) => !covered.has(c));
}

/** Received records grouped by category, newest first within each. */
export function receivedByCategory(received: readonly ReceivedSummary[]): [CategoryId, ReceivedSummary[]][] {
  const groups = new Map<CategoryId, ReceivedSummary[]>();
  for (const r of [...received].sort((a, b) => b.signedOffAt.localeCompare(a.signedOffAt))) {
    groups.set(r.category, [...(groups.get(r.category) ?? []), r]);
  }
  return [...groups.entries()];
}
