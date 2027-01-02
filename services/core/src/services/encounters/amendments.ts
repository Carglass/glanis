import type {
  Addendum,
  Conflict,
  Forbidden,
  Invalid,
  NotFound,
  RecordCorrectionInput,
  RecordRetraction,
  RecordRetractionInput,
} from "@glanis/api-contract";
import { withoutWrongPatientItems } from "@glanis/api-contract";
import {
  type CategoryId,
  Crypto,
  contentHash,
  contentIssues,
  isExternalAuthor,
  newId,
  type RecordId,
  type RecordVersion,
  type StatusAssertion,
  type Subject,
  signingInput,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSignerError } from "../../crypto/org-signer";
import { conflict, invalid, notFound } from "../../errors";
import { appendAudit, appendAuditBatch } from "../../repos/audit";
import {
  type AddendumRow,
  getEncounter,
  insertAddendum,
  insertStatusAssertion,
  isMisfiled,
  listAddenda,
  listPatientEncounters,
  listRecordStatusAssertions,
  listStatusAssertions,
  updateEncounter,
} from "../../repos/encounters";
import { appendFeed } from "../../repos/feed";
import { flagRetractedLabOrders, getLabOrder, updateLabOrder } from "../../repos/lab-orders";
import { chainHeads, listRecordVersions, listVersions } from "../../repos/records";
import { deleteUnreleased } from "../../repos/unreleased-versions";
import { type ClinicianPrincipal, nowIso, orgTransaction } from "../context";
import { returnWithdrawnReport } from "../external-reports";
import { endContactAbout, followSignedNote } from "../follow-ups";
import { auditFlagged } from "../lab-orders";
import { signAsOrganization } from "../org-keys";
import { requireCurrentActor } from "../staff-authority";
import { retractionView, sameInterpretation, validVitalCorrection } from "./chart";
import { actorOf, isOpen, PHYSICIAN, requireRole, type SigningServices } from "./context";
import { newRecord, publish } from "./publication";
import { chartReferences, withoutWrongPatientUpdates } from "./sources";

const addendumView = (a: AddendumRow, displayName: string): Addendum => ({
  id: a.id,
  encounterId: a.encounterId,
  text: a.text,
  author: { clinicianId: a.authorId, displayName, role: a.authorRole },
  createdAt: a.createdAt,
  recordId: a.recordId,
  versionId: a.versionId,
});

/** Appends an attributed, timestamped addendum to a signed note; the signed note stays intact. */
export const addAddendum = (
  c: ClinicianPrincipal,
  encounterId: string,
  text: string,
  id: string,
): Effect.Effect<Addendum, Forbidden | NotFound | Conflict | SqlError | OrgSignerError, SigningServices> =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const row = yield* getEncounter(c.organizationId, encounterId, { lock: true });
        if (!row) return yield* notFound("Encounter");
        if (row.status !== "signed")
          return yield* conflict("Only a signed encounter takes addenda; edit the note instead");
        if (yield* isMisfiled(row)) return yield* conflict("This visit was retracted as wrong patient.");
        const [existing] = yield* listAddenda(c.organizationId, { id });
        if (existing) {
          if (existing.encounterId !== row.id || existing.authorId !== c.clinicianId || existing.text !== text)
            return yield* conflict("Submission ID already used for another addendum.");
          if (
            (yield* listRecordStatusAssertions(c.organizationId, existing.recordId)).some(
              ({ assertion: { body } }) =>
                body.status === "retracted-wrong-patient" || body.versionId === existing.versionId,
            )
          )
            return yield* conflict("This addendum was retracted.");
          return addendumView(existing, c.displayName);
        }
        const at = yield* nowIso;
        const version = yield* publish(
          c,
          row.subject,
          newRecord("encounters", [...row.documentation.labels, ...(row.documentation.sourceLabels ?? [])], {
            title: `Addendum — visit of ${row.arrivedAt.slice(0, 10)}`,
            text,
            encounterId: row.id,
            effectiveAt: at,
          }),
          at,
          at,
        );
        const addendum: AddendumRow = {
          organizationId: c.organizationId,
          id,
          encounterId: row.id,
          subject: row.subject,
          authorId: c.clinicianId,
          authorRole: c.role,
          text,
          recordId: version.header.body.recordId,
          versionId: version.header.body.versionId,
          createdAt: at,
        };
        yield* insertAddendum(addendum);
        yield* appendAudit(c.organizationId, {
          type: "encounter-addendum-added",
          at,
          actor: actorOf(c),
          subject: row.subject,
          details: { encounterId: row.id, addendumId: id, versionId: version.header.body.versionId },
        });
        return addendumView(addendum, c.displayName);
      }),
    );
  });

const loadRecord = (c: ClinicianPrincipal, recordId: string) =>
  Effect.gen(function* () {
    const versions = yield* listRecordVersions(c.organizationId, recordId);
    if (versions.length === 0) return yield* notFound("Record");
    const assertions = yield* listRecordStatusAssertions(c.organizationId, recordId);
    const [head] = chainHeads(versions);
    if (!head) return yield* Effect.die(new Error(`record ${recordId} has no head version`));
    return { versions, head, assertions };
  });

/** A versioned correction: the record's next version, pointing back at the current one. */
export const correctRecord = (
  c: ClinicianPrincipal,
  recordId: string,
  input: RecordCorrectionInput,
): Effect.Effect<
  RecordVersion,
  Forbidden | NotFound | Conflict | Invalid | SqlError | OrgSignerError,
  SigningServices
> =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const { head, assertions } = yield* loadRecord(c, recordId);
        const h = head.header.body;
        if (h.category === "vitals" && !validVitalCorrection(input.content.components ?? []))
          return yield* conflict(
            "Corrected measurements must be unique, in range and consistent with the calculated BMI.",
          );
        if (h.category === "encounters") return yield* conflict("Signed notes are amended with an addendum");
        if (isExternalAuthor(h.author))
          return yield* conflict("An outside report keeps its author's content. Sign an interpretation instead.");
        if (!sameInterpretation(head.content, input.content))
          return yield* conflict("A correction cannot change which report an interpretation is about.");
        // The signed reference and the tracked order must keep saying the same. Labels may still change.
        if (
          (head.content.order?.id ?? input.content.order?.id) !== undefined &&
          contentHash(yield* Crypto, input.content) !== h.contentHash
        )
          return yield* conflict("A tracked laboratory order cannot be corrected. Cancel it and place another.");
        const issues = contentIssues(h.category, input.content);
        if (issues.length > 0) return yield* invalid("The corrected content is inconsistent", { issues });
        if (assertions.some((a) => a.assertion.body.status === "retracted-wrong-patient")) {
          return yield* conflict("This record was retracted as filed on the wrong patient");
        }
        if (h.versionId !== input.expectedVersionId) {
          return yield* conflict("This record has a newer version. Review it before correcting.");
        }
        const at = yield* nowIso;
        const version = yield* publish(
          c,
          h.subject,
          {
            recordId: h.recordId,
            previous: head,
            category: h.category,
            labels: input.labels,
            content: input.content,
          },
          at,
          at,
        );
        yield* followSignedNote(c, version, at);
        // The order goes to the laboratory with the labels of its signed record.
        const orderId = head.content.order?.id;
        const order = orderId === undefined ? undefined : yield* getLabOrder(c.organizationId, orderId);
        if (order) yield* updateLabOrder({ ...order, labels: version.header.body.labels });
        const correction = {
          at,
          actor: actorOf(c),
          subject: h.subject,
          details: { recordId: h.recordId, versionId: version.header.body.versionId, previousVersionId: h.versionId },
        };
        // Keep the reason in the verified provider chain. A private nonce prevents guessing it
        // from the previous hash exposed by the following patient-visible event.
        yield* appendAuditBatch(c.organizationId, [
          {
            ...correction,
            type: "record-correction-reason",
            details: { ...correction.details, reason: input.reason, nonce: newId() },
          },
          { ...correction, type: "record-corrected" },
        ]);
        return version;
      }),
    );
  });

/** Entered-in-error (one version) or wrong-patient (the whole record) retraction, signed and fed to the patient. */
export const retractRecord = (
  c: ClinicianPrincipal,
  recordId: string,
  input: RecordRetractionInput,
): Effect.Effect<
  RecordRetraction,
  Forbidden | NotFound | Conflict | Invalid | SqlError | OrgSignerError,
  SigningServices
> =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const { versions, head, assertions } = yield* loadRecord(c, recordId);
        const h = head.header.body;
        const at = yield* nowIso;
        let body: StatusAssertion;
        if (input.status === "retracted-wrong-patient") {
          const done = assertions.find((a) => a.assertion.body.status === "retracted-wrong-patient");
          if (done) return retractionView(done);
          body = {
            type: "status",
            status: input.status,
            organizationId: h.organizationId,
            recordId: h.recordId,
            issuedAt: at,
          };
        } else {
          if (!input.versionId) return yield* invalid("Name the version entered in error", { missing: ["versionId"] });
          if (!versions.some((v) => v.header.body.versionId === input.versionId))
            return yield* notFound("Record version");
          const done = assertions.find(
            (a) => a.assertion.body.status === "entered-in-error" && a.assertion.body.versionId === input.versionId,
          );
          if (done) return retractionView(done);
          body = {
            type: "status",
            status: "entered-in-error",
            organizationId: h.organizationId,
            recordId: h.recordId,
            versionId: VersionId.make(input.versionId),
            issuedAt: at,
          };
        }
        if (body.status === "retracted-wrong-patient") yield* containMisfiledSources(c, body, h.subject, input.reason);
        return yield* publishRetraction(c, body, h.subject, input.reason);
      }),
    );
  });

const publishRetraction = (c: ClinicianPrincipal, body: StatusAssertion, subject: Subject, reason: string) =>
  Effect.gen(function* () {
    const at = body.issuedAt;
    const assertion = yield* signAsOrganization(body.organizationId, body);
    const id = newId();
    yield* insertStatusAssertion({
      id,
      assertion,
      subject,
      reason,
      actorId: c.clinicianId,
    });
    yield* appendFeed(body.organizationId, subject, "status-assertion", at, {
      signedBytes: signingInput(body),
      signatures: assertion.signatures,
    });
    // A version retracted before its release never reaches the patient, and neither do the unreleased versions
    // it superseded: the patient's app would otherwise show the older one as current.
    yield* deleteUnreleased(
      body.organizationId,
      body.status === "entered-in-error" ? { through: body.versionId } : { recordId: body.recordId },
    );
    yield* appendAudit(c.organizationId, {
      type: "record-retracted",
      at,
      actor: actorOf(c),
      subject,
      details: {
        recordId: body.recordId,
        status: body.status,
        versionId: body.status === "entered-in-error" ? body.versionId : null,
      },
    });
    const flagged = yield* flagRetractedLabOrders(body.organizationId, body.recordId, body.status, at);
    yield* auditFlagged(c, subject, flagged, body.status, at);
    yield* returnWithdrawnReport(c, body.recordId, at);
    yield* endContactAbout(c, subject, body.recordId, at);
    return retractionView({ id, assertion, reason });
  });

// Wrong-patient assertions cover whole chains. A primary note owns its visit's
// publications. Later visits lose dependent text and retain independent results.
const containMisfiledSources = (
  c: ClinicianPrincipal,
  body: Extract<StatusAssertion, { status: "retracted-wrong-patient" }>,
  subject: Subject,
  reason: string,
) =>
  Effect.gen(function* () {
    const org = c.organizationId;
    const versions = yield* listVersions(org, subject);
    const byVersion = new Map(versions.map((v) => [v.header.body.versionId, v.header.body.recordId]));
    const visits = yield* listPatientEncounters(org, subject);
    const affected = new Set([body.recordId]);
    const already = new Set(
      (yield* listStatusAssertions(org, subject))
        .filter((a) => a.assertion.body.status === "retracted-wrong-patient")
        .map((a) => a.assertion.body.recordId),
    );
    already.add(body.recordId);
    const dependents = new Map<RecordId, Set<RecordId>>();
    const edge = (from: RecordId, to: RecordId) => {
      const targets = dependents.get(from) ?? new Set<RecordId>();
      targets.add(to);
      dependents.set(from, targets);
    };
    for (const e of visits) {
      const primary = e.publishedVersionIds[0];
      const note = primary && byVersion.get(primary);
      if (!note) continue;
      if (note === body.recordId)
        for (const id of e.publishedVersionIds) {
          const output = byVersion.get(id);
          if (output) affected.add(output);
        }
      for (const id of e.documentation.sourceVersionIds ?? []) {
        const source = byVersion.get(id);
        if (source) edge(source, note);
      }
      // Only these reconciliation lines contribute text to renderNote.
      for (const m of e.rooming.medicationReconciliation) if (m.status !== "taking") edge(m.recordId, note);
    }
    const primaryByVisit = new Map(visits.map((e) => [e.id, e.publishedVersionIds[0]]));
    for (const v of versions) {
      const h = v.header.body;
      if (v.content.interprets) edge(v.content.interprets.recordId, h.recordId);
      if (h.category !== "encounters" || !v.content.encounterId) continue;
      const primary = primaryByVisit.get(v.content.encounterId);
      const note = primary && byVersion.get(primary);
      if (note && note !== h.recordId) edge(note, h.recordId);
    }
    // Records the visit itself published that renderNote copies (a diagnosis added to the
    // problem list, vitals, an order, the care plan): misfiling one withdraws the note too.
    // Only the visit's own publications count, not records that merely name the encounter.
    const rendered = new Set<CategoryId>(["conditions", "vitals", "care-plan"]);
    const versionById = new Map(versions.map((v) => [v.header.body.versionId as string, v]));
    for (const e of visits) {
      const [primary, ...outputs] = e.publishedVersionIds;
      const note = primary && byVersion.get(primary);
      if (!note) continue;
      for (const id of outputs) {
        const v = versionById.get(id);
        if (!v || v.header.body.previousVersionId !== null) continue;
        // Lab orders share the category but do not render the narrative care plan.
        if (v.header.body.category === "care-plan" && !v.content.order) {
          for (const sourceId of e.documentation.carePlanSourceVersionIds ?? []) {
            const source = byVersion.get(sourceId);
            if (source) edge(source, v.header.body.recordId);
          }
        }
        if (rendered.has(v.header.body.category) || v.content.order) edge(v.header.body.recordId, note);
      }
    }
    // Set iteration visits newly added records and terminates even on cycles.
    for (const source of affected) for (const target of dependents.get(source) ?? []) affected.add(target);
    // Staged chart actions are not publications. Remove withdrawn references from
    // open drafts and advance the revision so another editor cannot restore them.
    for (const e of visits) {
      if (!isOpen(e) || !chartReferences(e).some((r) => affected.has(r.recordId))) continue;
      yield* updateEncounter({
        ...e,
        rooming: withoutWrongPatientItems(e.rooming, affected),
        documentation: withoutWrongPatientUpdates(e.documentation, affected),
        updatedAt: body.issuedAt,
        revision: e.revision + 1,
      });
    }
    for (const recordId of affected)
      if (!already.has(recordId)) yield* publishRetraction(c, { ...body, recordId }, subject, reason);
  });
