import type { DocumentationView } from "@glanis/api-contract";
import type { ClinicianLabel, RecordId, VersionId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import { type EncounterRow, listStatusAssertions } from "../../repos/encounters";
import { batch } from "../../repos/query";
import { listVersionHeaders, type UnsignedRecordVersion } from "../../repos/records";
import { isActiveStatus, type RecordState } from "./chart";

/** What a source check reads. `versions` may hold only the cited ones, so nothing else can be concluded from it. */
export interface SourceState {
  readonly versions: readonly Pick<UnsignedRecordVersion, "header">[];
  readonly assertions: RecordState["assertions"];
}

export const withoutWrongPatientUpdates = (doc: DocumentationView, wrong: ReadonlySet<string>): DocumentationView => ({
  ...doc,
  problemUpdates: doc.problemUpdates.filter((p) => !wrong.has(p.recordId)),
  medicationChanges: doc.medicationChanges.filter((m) => m.action === "start" || !wrong.has(m.recordId)),
});

export const inspectSources = (row: EncounterRow, state: SourceState) => {
  const wrong = new Set<RecordId>();
  const erroneous = new Set<VersionId>();
  for (const {
    assertion: { body },
  } of state.assertions) {
    if (body.status === "retracted-wrong-patient") wrong.add(body.recordId);
    else erroneous.add(body.versionId);
  }
  const required = citedVersions(row);
  const labels = new Set<ClinicianLabel>();
  for (const version of state.versions) {
    const h = version.header.body;
    if (!required.has(h.versionId) || wrong.has(h.recordId) || erroneous.has(h.versionId)) continue;
    required.delete(h.versionId);
    for (const label of h.labels) labels.add(label);
  }
  const planOnly = required.size > 0 && !row.documentation.sourceVersionIds?.some((id) => required.has(id));
  return { wrong, blocked: required.size > 0, planOnly, labels };
};

// A blank plan publishes nothing, so its stored citations wait for restored text.
const planCitations = (row: EncounterRow) =>
  row.documentation.carePlan.trim() ? (row.documentation.carePlanSourceVersionIds ?? []) : [];

// The note renders the plan, but a replaced plan must not leave stale citations in the note.
const citedVersions = (row: EncounterRow) =>
  new Set([...(row.documentation.sourceVersionIds ?? []), ...planCitations(row)]);

export const checkDraftSources = (row: EncounterRow) =>
  Effect.gen(function* () {
    const cited = [...citedVersions(row)];
    if (!cited.length && !chartReferences(row).length)
      return {
        wrong: new Set<RecordId>(),
        blocked: false,
        planOnly: false,
        state: undefined as SourceState | undefined,
      };
    const { organizationId: org, subject } = row;
    const [assertions, versions = []] = yield* cited.length
      ? batch([listStatusAssertions(org, subject), listVersionHeaders(org, subject, cited)])
      : batch([listStatusAssertions(org, subject)]);
    const state: SourceState = { versions, assertions };
    return { ...inspectSources(row, state), state };
  });

// Reconciliations without a successor still depend on the reviewed chart version.
export const chartReferences = (row: EncounterRow) => [
  ...row.rooming.medicationReconciliation,
  ...row.rooming.allergyReview.items,
  ...row.documentation.problemUpdates,
  ...row.documentation.medicationChanges.filter((m) => m.action === "stop"),
];
export const changedReferences = (row: EncounterRow, state: RecordState) =>
  chartReferences(row).filter(({ recordId, versionId }) => {
    const current = state.active.get(recordId);
    return !current || !isActiveStatus(current) || current.header.body.versionId !== versionId;
  });
