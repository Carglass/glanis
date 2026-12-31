import {
  BUILTIN_SOAP_TEMPLATE,
  type CancelEncounterInput,
  type Conflict,
  type DocumentationInput,
  type Encounter,
  expandSmartText,
  type Forbidden,
  type Invalid,
  type NotFound,
  type RoomingInput,
  vitalsView,
  withoutWrongPatientItems,
} from "@glanis/api-contract";
import { bytesEqual, type ClinicianLabel, canonicalBytes, type RecordId, type VersionId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";
import { conflict, forbidden, invalid, notFound } from "../../errors";
import { appendAudit } from "../../repos/audit";
import { getClinicalSettings } from "../../repos/clinical-settings";
import { type EncounterRow, getEncounter, updateEncounter } from "../../repos/encounters";
import { flagVisitLabOrders } from "../../repos/lab-orders";
import { type ClinicianPrincipal, nowIso, orgTransaction } from "../context";
import { auditFlagged } from "../lab-orders";
import { requireCurrentActor } from "../staff-authority";
import { heldResults, recordState, summarize } from "./chart";
import { actorOf, CLINICAL, isOpen, PHYSICIAN, requireRole, type Services, stale } from "./context";
import { checkDraftSources, inspectSources, withoutWrongPatientUpdates } from "./sources";
import { emptyDocumentation, resolveTemplate, templateById } from "./templates";
import { encounterView } from "./views";

const sameJson = (a: unknown, b: unknown) => bytesEqual(canonicalBytes(a), canonicalBytes(b));

/** Locks an open encounter for change, in the organization transaction. */
const lockOpen = (c: ClinicianPrincipal, encounterId: string) =>
  Effect.gen(function* () {
    const row = yield* getEncounter(c.organizationId, encounterId, { lock: true });
    if (!row) return yield* notFound("Encounter");
    if (!isOpen(row)) return yield* conflict(`This encounter is ${row.status} and can no longer change`);
    return row;
  });

const canonicalRooming = (row: EncounterRow, input: RoomingInput) =>
  Effect.gen(function* () {
    if (!input.medicationReconciliation.length && !input.allergyReview.items.length) {
      return { rooming: input, state: undefined };
    }
    const state = yield* recordState(row.organizationId, row.subject);
    const records = state.active;
    const { wrong } = inspectSources(row, state);
    if ([...input.medicationReconciliation, ...input.allergyReview.items].some((item) => wrong.has(item.recordId)))
      return yield* conflict("A rooming entry was withdrawn. Review the chart again.");
    const named = <T extends { recordId: RecordId; versionId: VersionId; title: string }>(item: T) => {
      const record = records.get(item.recordId);
      return record?.header.body.versionId === item.versionId ? { ...item, title: record.content.title } : item;
    };
    return {
      rooming: {
        ...input,
        medicationReconciliation: input.medicationReconciliation.map(named),
        allergyReview: { ...input.allergyReview, items: input.allergyReview.items.map(named) },
      },
      state,
    };
  });

export const saveRooming = (
  c: ClinicianPrincipal,
  encounterId: string,
  input: { readonly expectedRevision: number; readonly rooming: RoomingInput },
): Effect.Effect<Encounter, Forbidden | NotFound | Conflict | SqlError, Services> =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const row = yield* lockOpen(c, encounterId);
        // Display names come from the referenced signed versions, never from the caller.
        const { rooming, state } = yield* canonicalRooming(row, input.rooming);
        // A retried save of what is already stored is acknowledged.
        if (sameJson(row.rooming, rooming)) return yield* encounterView(row, { state });
        if (row.revision !== input.expectedRevision) return yield* stale();
        const next: EncounterRow = {
          ...row,
          rooming,
          revision: row.revision + 1,
          updatedAt: yield* nowIso,
        };
        yield* updateEncounter(next);
        return yield* encounterView(next, { state });
      }),
    );
  });

/** `arrived → roomed`: the patient is ready for the clinician. Seeds the note with the chief complaint. */
export const completeRooming = (
  c: ClinicianPrincipal,
  encounterId: string,
  expectedRevision: number,
): Effect.Effect<Encounter, Forbidden | NotFound | Conflict | Invalid | SqlError, Services> =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const row = yield* lockOpen(c, encounterId);
        if (row.status !== "arrived") return yield* encounterView(row);
        if (row.revision !== expectedRevision) return yield* stale();
        if (row.rooming.chiefComplaint.trim() === "") {
          return yield* invalid("Record the reason for visit before completing rooming", {
            missing: ["chief-complaint"],
          });
        }
        const at = yield* nowIso;
        const template = yield* resolveTemplate(row);
        const state = yield* recordState(row.organizationId, row.subject);
        const summary = summarize(state, row.subject, yield* heldResults(row.organizationId, row.subject));
        const { unitSystem: units } = yield* getClinicalSettings(row.organizationId);
        const rooming = { ...row.rooming, vitals: vitalsView(row.rooming.vitals) };
        const sourceLabels = new Set(row.documentation.sourceLabels);
        const sourceVersionIds = new Set(row.documentation.sourceVersionIds);
        const inherit = (labels: readonly ClinicianLabel[], versions: readonly VersionId[]) => {
          for (const label of labels) sourceLabels.add(label);
          for (const v of versions) sourceVersionIds.add(v);
        };
        const sections = row.documentation.sections.map((section) => {
          const text = template?.sections.find((s) => s.key === section.key)?.defaultText;
          return !section.text && text
            ? {
                ...section,
                text: expandSmartText(text, { summary, rooming, inherit, units, phrases: template?.phrases ?? [] }),
              }
            : section;
        });
        if (sections.some((s) => s.text.length > 20_000))
          return yield* invalid("Expanded template exceeds 20,000 characters in one section. Shorten the template.");
        const [first] = sections;
        if (first && first.text.trim() === "") sections[0] = { ...first, text: row.rooming.chiefComplaint };
        const next: EncounterRow = {
          ...row,
          status: "roomed",
          roomedAt: at,
          documentation: {
            ...row.documentation,
            sections,
            sourceVersionIds: [...sourceVersionIds],
            sourceLabels: [...sourceLabels],
          },
          revision: row.revision + 1,
          updatedAt: at,
        };
        yield* updateEncounter(next);
        yield* appendAudit(c.organizationId, {
          type: "encounter-roomed",
          at,
          actor: actorOf(c),
          subject: row.subject,
          details: { encounterId: row.id },
        });
        return yield* encounterView(next, { state });
      }),
    );
  });

export const saveDocumentation = (
  c: ClinicianPrincipal,
  encounterId: string,
  input: { readonly expectedRevision: number; readonly documentation: DocumentationInput },
): Effect.Effect<Encounter, Forbidden | NotFound | Conflict | SqlError, Services> =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const row = yield* lockOpen(c, encounterId);
        if (row.status === "arrived") return yield* conflict("Complete rooming before documentation.");
        // Reads hide plan citations, so an omitted list keeps them through edits and temporary blanks.
        // Over-withdrawing a plan on retraction is safer than losing provenance. Only an explicit
        // list replaces them. Sources ignore them while the plan is blank.
        const carePlanSourceVersionIds = [
          ...new Set(input.documentation.carePlanSourceVersionIds ?? row.documentation.carePlanSourceVersionIds ?? []),
        ];
        const sourceVersionIds = [
          ...new Set([...(row.documentation.sourceVersionIds ?? []), ...(input.documentation.sourceVersionIds ?? [])]),
        ];
        // Newly cited versions are checked too, so a citation withdrawn since it was copied is refused unsaved.
        const candidate: EncounterRow = {
          ...row,
          documentation: {
            ...row.documentation,
            carePlan: input.documentation.carePlan,
            carePlanSourceVersionIds,
            sourceVersionIds,
            problemUpdates: input.documentation.problemUpdates,
            medicationChanges: input.documentation.medicationChanges,
          },
        };
        const { state: checkedState, ...currentSources } = yield* checkDraftSources(candidate);
        if (
          input.documentation.problemUpdates.some((p) => currentSources.wrong.has(p.recordId)) ||
          input.documentation.medicationChanges.some((m) => m.action === "stop" && currentSources.wrong.has(m.recordId))
        )
          return yield* conflict("A chart entry was withdrawn. Review the visit again.");
        if (currentSources.blocked)
          return yield* conflict("A copied chart source was withdrawn. Discard the copied text or start a clean note.");
        const documentation: EncounterRow["documentation"] = {
          ...input.documentation,
          carePlanSourceVersionIds,
          sourceVersionIds,
          sourceLabels: [
            ...new Set([...(row.documentation.sourceLabels ?? []), ...(input.documentation.sourceLabels ?? [])]),
          ],
        };
        const { templateId } = documentation;
        // Templates are never deleted, so the one already on the note needs no lookup.
        if (
          !templateId ||
          (templateId !== row.documentation.templateId && !(yield* templateById(row.organizationId, templateId)))
        )
          return yield* conflict("Select a clinic note template.");
        if (row.status === "in_progress" && sameJson(row.documentation, documentation))
          return yield* encounterView(row, { state: checkedState });
        if (row.revision !== input.expectedRevision) return yield* stale();
        const at = yield* nowIso;
        const next: EncounterRow = {
          ...row,
          documentation,
          status: "in_progress",
          startedAt: row.startedAt ?? at,
          clinicianId: row.clinicianId ?? c.clinicianId,
          revision: row.revision + 1,
          updatedAt: at,
        };
        yield* updateEncounter(next);
        return yield* encounterView(next, { state: checkedState });
      }),
    );
  });

/** A withdrawn source cannot be removed independently of the text it supplied. */
export const resetDocumentation = (
  c: ClinicianPrincipal,
  encounterId: string,
  expectedRevision: number,
  planOnly = false,
) =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const row = yield* lockOpen(c, encounterId);
        if (row.revision !== expectedRevision) return yield* stale();
        const sources = yield* checkDraftSources(row);
        if (!sources.blocked || !row.roomedAt) return yield* conflict("Only a blocked unsigned note can be reset.");
        if (planOnly && !sources.planOnly)
          return yield* conflict("The note also has a withdrawn source. Review the visit again.");
        const at = yield* nowIso;
        const next: EncounterRow = {
          ...row,
          rooming: withoutWrongPatientItems(row.rooming, sources.wrong),
          documentation: planOnly
            ? {
                ...withoutWrongPatientUpdates(row.documentation, sources.wrong),
                carePlan: "",
                carePlanSourceVersionIds: [],
              }
            : emptyDocumentation((yield* resolveTemplate(row)) ?? BUILTIN_SOAP_TEMPLATE),
          status: "in_progress",
          clinicianId: row.clinicianId ?? c.clinicianId,
          startedAt: row.startedAt ?? at,
          revision: row.revision + 1,
          updatedAt: at,
        };
        yield* updateEncounter(next);
        yield* appendAudit(c.organizationId, {
          type: "encounter-documentation-reset",
          at,
          actor: actorOf(c),
          subject: row.subject,
          details: { encounterId, previousRevision: row.revision, planOnly },
        });
        return yield* encounterView(next);
      }),
    );
  });

/** Closes an abandoned encounter (e.g. left without being seen) with an attributed, audited reason. */
export const cancelEncounter = (
  c: ClinicianPrincipal,
  encounterId: string,
  input: CancelEncounterInput,
): Effect.Effect<Encounter, Forbidden | NotFound | Conflict | SqlError, Services> =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const row = yield* getEncounter(c.organizationId, encounterId, { lock: true });
        if (!row) return yield* notFound("Encounter");
        if (!input.reason.trim()) return yield* conflict("Enter a cancellation reason.");
        if (row.status === "cancelled" && row.cancelReason === input.reason) return yield* encounterView(row);
        if (!isOpen(row)) return yield* conflict(`This encounter is ${row.status} and can no longer be cancelled`);
        const allowed = c.role === "physician" || (c.role === "nurse" && row.status !== "in_progress");
        if (!allowed) return yield* forbidden(`The ${c.role} role may not cancel an encounter that is ${row.status}`);
        if (row.revision !== input.expectedRevision) return yield* stale();
        const at = yield* nowIso;
        const next: EncounterRow = {
          ...row,
          status: "cancelled",
          cancelledAt: at,
          cancelledBy: c.clinicianId,
          cancelReason: input.reason,
          revision: row.revision + 1,
          updatedAt: at,
        };
        yield* updateEncounter(next);
        yield* appendAudit(c.organizationId, {
          type: "encounter-cancelled",
          at,
          actor: actorOf(c),
          subject: row.subject,
          details: { encounterId: row.id, reason: input.reason, previousStatus: row.status },
        });
        // An order can outlive its visit: only a person decides what happens to it.
        yield* auditFlagged(
          c,
          row.subject,
          yield* flagVisitLabOrders(c.organizationId, row.id, at),
          "visit-cancelled",
          at,
        );
        return yield* encounterView(next);
      }),
    );
  });
