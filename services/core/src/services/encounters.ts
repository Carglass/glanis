import {
  type ActiveRecord,
  type Addendum,
  BUILTIN_SOAP_TEMPLATE,
  BUILTIN_SOAP_TEMPLATE_ID,
  type CancelEncounterInput,
  type CheckInSource,
  type ClinicalSummary,
  type Conflict,
  type DocumentationInput,
  type DocumentationView,
  EMPTY_ROOMING,
  type Encounter,
  type EncounterSummary,
  expandSmartText,
  type Forbidden,
  formatVitals,
  type Invalid,
  type NoteTemplate,
  type NoteTemplateInput,
  type NotFound,
  OPEN_ENCOUNTER_STATUSES,
  type RecordCorrectionInput,
  type RecordRetraction,
  type RecordRetractionInput,
  type RoomingInput,
  type SignedEncounter,
  type SignValidation,
  type StaffRef,
  type StaffRole,
  signOffBlockers,
  type TrackerRow,
  Vitals,
  vitalsView,
} from "@glanis/api-contract";
import {
  type AuditActor,
  bytesEqual,
  type CategoryId,
  type ClinicianId,
  type ClinicianLabel,
  Crypto,
  canonicalBytes,
  contentHash,
  labelsAtSignOff,
  newId,
  type ObservationComponent,
  type OrganizationId,
  type RecordContent,
  RecordId,
  type RecordVersion,
  type RecordVersionHeader,
  type StatusAssertion,
  type Subject,
  signingInput,
  TAXONOMY_VERSION,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { conflict, forbidden, invalid, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import {
  type EncounterListRow,
  type EncounterRow,
  getEncounter,
  getEncounterByAppointment,
  getStaff,
  getTemplate,
  getTemplateForVisitType,
  insertAddendum,
  insertEncounter,
  insertStatusAssertion,
  isMisfiled,
  listAddenda,
  listOpenEncounters,
  listPatientEncounters,
  listRecordStatusAssertions,
  listStatusAssertions,
  listTemplates as listTemplateRows,
  type StaffRow,
  type StoredStatusAssertion,
  updateEncounter,
  upsertTemplate,
} from "../repos/encounters";
import { appendFeed } from "../repos/feed";
import { getHostedOrganization } from "../repos/organizations";
import { getPatient } from "../repos/patients";
import { chainHeads, insertVersion, listRecordVersions, listVersions } from "../repos/records";
import { type ClinicianPrincipal, NodeIdentity, nowIso, nowMillis, orgRead, orgTransaction } from "./context";
import { signAsOrganization } from "./org-keys";
import { requireCurrentActor } from "./staff-authority";

type Services = SqlClient.SqlClient | Crypto;
type SigningServices = Services | OrgSigner | NodeIdentity;

// ── Roles ───────────────────────────────────────────────────────────────

const CLINICAL: readonly StaffRole[] = ["nurse", "physician"];
const PHYSICIAN: readonly StaffRole[] = ["physician"];
const TRACKER: readonly StaffRole[] = ["nurse", "physician", "admin"];

const requireRole = (c: ClinicianPrincipal, allowed: readonly StaffRole[]): Effect.Effect<void, Forbidden> =>
  (allowed as readonly string[]).includes(c.role)
    ? Effect.void
    : Effect.fail(forbidden(`The ${c.role} role may not do this`, { allowedRoles: allowed }));

const actorOf = (c: ClinicianPrincipal): AuditActor => ({ kind: "clinician", id: c.clinicianId });

// ── Check-in (called by scheduling inside its own orgTransaction) ───────

export interface CheckInEncounterInput {
  readonly organizationId: OrganizationId;
  readonly subject: Subject;
  /** The appointment being checked in; null for a walk-in. A retry for the same appointment returns the same encounter. */
  readonly appointmentId: string | null;
  /** Attending clinician; null when not yet assigned. */
  readonly clinicianId: ClinicianId | null;
  /** Appointment type name; selects the default note template. */
  readonly visitType: string | null;
  readonly noteTemplateId?: string | null;
  /** Reason for visit given at check-in; seeds the chief complaint. */
  readonly reasonForVisit: string | null;
  readonly source: CheckInSource;
  readonly actor: AuditActor;
  readonly at: string;
}

/**
 * Opens the encounter (`arrived`) for a check-in. Runs inside the caller's `orgTransaction`
 * (RLS context set, organization lock held) so the appointment and encounter change together.
 */
export const openEncounterAtCheckIn = (
  input: CheckInEncounterInput,
): Effect.Effect<{ encounterId: string; created: boolean }, NotFound | Conflict | SqlError, Services> =>
  Effect.gen(function* () {
    const org = input.organizationId;
    if (input.appointmentId !== null) {
      const existing = yield* getEncounterByAppointment(org, input.appointmentId);
      if (existing) return { encounterId: existing.id, created: false };
    }
    const patient = yield* getPatient(org, input.subject);
    if (!patient) return yield* notFound("Patient");
    if (input.clinicianId !== null) {
      const staff = (yield* getStaff(org, [input.clinicianId])).get(input.clinicianId);
      if (!staff?.active || staff.role !== "physician")
        return yield* conflict("The attending clinician is not an active member of this clinic");
    }
    const template = input.noteTemplateId
      ? yield* templateById(org, input.noteTemplateId)
      : yield* defaultTemplate(org, input.visitType);
    if (!template) return yield* conflict("The appointment type references an unavailable note template.");
    const row: EncounterRow = {
      organizationId: org,
      id: newId(),
      subject: patient.subject,
      appointmentId: input.appointmentId,
      clinicianId: input.clinicianId,
      visitType: input.visitType,
      source: input.source,
      status: "arrived",
      revision: 1,
      rooming: { ...EMPTY_ROOMING, chiefComplaint: (input.reasonForVisit ?? "").slice(0, 2000) },
      documentation: emptyDocumentation(template),
      arrivedAt: input.at,
      roomedAt: null,
      startedAt: null,
      signedAt: null,
      signedBy: null,
      signedByRole: null,
      cancelledAt: null,
      cancelledBy: null,
      cancelReason: null,
      publishedVersionIds: [],
      updatedAt: input.at,
    };
    if (!(yield* insertEncounter(row))) {
      // Lost a race with a concurrent check-in of the same appointment.
      const existing = input.appointmentId ? yield* getEncounterByAppointment(org, input.appointmentId) : undefined;
      if (!existing) return yield* conflict("This appointment is already checked in");
      return { encounterId: existing.id, created: false };
    }
    yield* appendAudit(org, {
      type: "encounter-opened",
      at: input.at,
      actor: input.actor,
      subject: patient.subject,
      details: { encounterId: row.id, appointmentId: input.appointmentId, source: input.source },
    });
    return { encounterId: row.id, created: true };
  });

// ── Templates ───────────────────────────────────────────────────────────

const emptyDocumentation = (template: NoteTemplate): DocumentationView => ({
  templateId: template.id,
  sections: template.sections.map((s) => ({ key: s.key, title: s.title, text: "" })),
  diagnoses: [],
  problemUpdates: [],
  medicationChanges: [],
  procedures: [],
  carePlan: "",
  labels: [],
});

const templateById = (org: string, id: string | null) =>
  Effect.gen(function* () {
    if (id === null) return null;
    const stored = yield* getTemplate(org, id);
    if (stored) return stored;
    return id === BUILTIN_SOAP_TEMPLATE_ID ? BUILTIN_SOAP_TEMPLATE : null;
  });

const defaultTemplate = (org: string, visitType: string | null) =>
  Effect.gen(function* () {
    const forType = visitType === null ? undefined : yield* getTemplateForVisitType(org, visitType);
    return forType ?? (yield* templateById(org, BUILTIN_SOAP_TEMPLATE_ID)) ?? BUILTIN_SOAP_TEMPLATE;
  });

export const listNoteTemplates = (c: ClinicianPrincipal) =>
  Effect.gen(function* () {
    yield* requireRole(c, TRACKER);
    const stored = yield* orgRead(c.organizationId, listTemplateRows(c.organizationId));
    const builtinOverridden = stored.some((t) => t.id === BUILTIN_SOAP_TEMPLATE_ID);
    return { templates: builtinOverridden ? stored : [BUILTIN_SOAP_TEMPLATE, ...stored] };
  });

export const putNoteTemplate = (
  c: ClinicianPrincipal,
  templateId: string,
  input: NoteTemplateInput,
): Effect.Effect<NoteTemplate, Forbidden | Conflict | Invalid | SqlError, Services> =>
  Effect.gen(function* () {
    yield* requireRole(c, ["admin"]);
    const keys = input.sections.map((s) => s.key);
    if (new Set(keys).size !== keys.length) return yield* invalid("Section keys must be unique");
    const triggers = input.phrases.map((p) => p.trigger);
    if (new Set(triggers).size !== triggers.length) return yield* invalid("Phrase triggers must be unique");
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const at = yield* nowIso;
        const ok = yield* upsertTemplate({
          organizationId: c.organizationId,
          id: templateId,
          ...input,
          updatedBy: c.clinicianId,
          updatedAt: at,
        });
        if (!ok) return yield* conflict(`Another template is already the default for "${input.visitType}"`);
        yield* appendAudit(c.organizationId, {
          type: "note-template-updated",
          at,
          actor: actorOf(c),
          subject: null,
          details: { templateId, visitType: input.visitType },
        });
        return { id: templateId, ...input, builtin: false, updatedAt: at };
      }),
    );
  });

// ── Views ───────────────────────────────────────────────────────────────

const staffRef = (staff: Map<string, StaffRow>, id: string | null, role?: string | null): StaffRef | null => {
  if (id === null) return null;
  const s = staff.get(id);
  return { clinicianId: id as ClinicianId, displayName: s?.displayName ?? id, role: role ?? s?.role ?? "" };
};

const encounterView = (row: EncounterRow) =>
  Effect.gen(function* () {
    const org = row.organizationId;
    const patient = yield* getPatient(org, row.subject);
    if (!patient) return yield* Effect.die(new Error(`encounter ${row.id} has no patient`));
    const addenda = yield* listAddenda(org, { encounterId: row.id });
    const staff = yield* getStaff(
      org,
      [row.clinicianId, row.signedBy, row.cancelledBy, ...addenda.map((a) => a.authorId)].filter(
        (x): x is ClinicianId => x !== null,
      ),
    );
    const sources = yield* checkDraftSources(row);
    const blocked = row.status !== "signed" && sources.blocked;
    // Provenance stays in the database. Clients submit only new citations on subsequent edits.
    const { sourceVersionIds: _stored, ...documentation } = withoutWrongPatientUpdates(
      row.documentation,
      sources.wrong,
    );
    const rooming = blocked ? EMPTY_ROOMING : withoutWrongPatientItems(row.rooming, sources.wrong);
    const view: Encounter = {
      id: row.id,
      subject: row.subject,
      patient: { subject: patient.subject, displayName: patient.displayName, birthDate: patient.birthDate },
      appointmentId: row.appointmentId,
      visitType: row.visitType,
      source: row.source,
      status: row.status,
      revision: row.revision,
      clinician: staffRef(staff, row.clinicianId),
      rooming: { ...rooming, vitals: vitalsView(rooming.vitals) },
      documentation: blocked
        ? emptyDocumentation((yield* resolveTemplate(row)) ?? BUILTIN_SOAP_TEMPLATE)
        : documentation,
      ...(blocked ? { requiresNoteReset: true } : {}),
      arrivedAt: row.arrivedAt,
      roomedAt: row.roomedAt,
      startedAt: row.startedAt,
      signedAt: row.signedAt,
      signedBy: staffRef(staff, row.signedBy, row.signedByRole),
      cancelledAt: row.cancelledAt,
      cancelledBy: staffRef(staff, row.cancelledBy),
      cancelReason: blocked ? null : row.cancelReason,
      publishedVersionIds: row.publishedVersionIds,
      addenda: addenda.map(
        (a): Addendum => ({
          id: a.id,
          encounterId: a.encounterId,
          text: a.text,
          author: staffRef(staff, a.authorId, a.authorRole) as StaffRef,
          createdAt: a.createdAt,
          recordId: a.recordId,
          versionId: a.versionId,
        }),
      ),
      updatedAt: row.updatedAt,
    };
    return view;
  });

const summaryRows = (rows: readonly EncounterListRow[]) =>
  Effect.gen(function* () {
    const org = rows[0]?.encounter.organizationId;
    const staff = org
      ? yield* getStaff(
          org,
          rows.map((r) => r.encounter.clinicianId).filter((x): x is ClinicianId => x !== null),
        )
      : new Map<string, StaffRow>();
    return rows.map(
      ({ encounter: e, patientName, misfiled }): EncounterSummary => ({
        misfiled,
        id: e.id,
        subject: e.subject,
        patientName,
        status: e.status,
        clinician: staffRef(staff, e.clinicianId),
        visitType: e.visitType,
        appointmentId: e.appointmentId,
        arrivedAt: e.arrivedAt,
        signedAt: e.signedAt,
        cancelledAt: e.cancelledAt,
      }),
    );
  });

/** Open encounters, oldest first. No clinical content: practice admins see it too. */
export const tracker = (c: ClinicianPrincipal) =>
  Effect.gen(function* () {
    yield* requireRole(c, TRACKER);
    const now = yield* nowMillis;
    const rows = yield* orgRead(c.organizationId, Effect.flatMap(listOpenEncounters(c.organizationId), summaryRows));
    return {
      encounters: rows.map(
        (r): TrackerRow => ({
          ...r,
          ageSeconds: Math.max(0, Math.floor((now - Date.parse(r.arrivedAt)) / 1000)),
        }),
      ),
    };
  });

export const listForPatient = (c: ClinicianPrincipal, subject: string) =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    const encounters = yield* orgRead(
      c.organizationId,
      Effect.gen(function* () {
        if (!(yield* getPatient(c.organizationId, subject))) return yield* notFound("Patient");
        return yield* summaryRows(yield* listPatientEncounters(c.organizationId, subject));
      }),
    );
    return { encounters };
  });

/** Opening an encounter shows clinical content: an institutional read, audited like a chart view. */
export const getEncounterView = (
  c: ClinicianPrincipal,
  encounterId: string,
): Effect.Effect<Encounter, Forbidden | NotFound | SqlError, Services> =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const row = yield* getEncounter(c.organizationId, encounterId);
        if (!row) return yield* notFound("Encounter");
        yield* appendAudit(c.organizationId, {
          type: "chart-viewed",
          at: yield* nowIso,
          actor: actorOf(c),
          subject: row.subject,
          details: { encounterId: row.id },
        });
        if (yield* isMisfiled(row)) return yield* notFound("Visit retracted as wrong patient");
        return yield* encounterView(row);
      }),
    );
  });

// ── Mutations ───────────────────────────────────────────────────────────

const sameJson = (a: unknown, b: unknown) => bytesEqual(canonicalBytes(a), canonicalBytes(b));

const stale = () => conflict("This encounter changed. Reload it and apply your change again.");

const isOpen = (row: EncounterRow) => OPEN_ENCOUNTER_STATUSES.includes(row.status);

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
    if (!input.medicationReconciliation.length && !input.allergyReview.items.length) return input;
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
      ...input,
      medicationReconciliation: input.medicationReconciliation.map(named),
      allergyReview: { ...input.allergyReview, items: input.allergyReview.items.map(named) },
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
        const rooming = yield* canonicalRooming(row, input.rooming);
        // A retried save of what is already stored is acknowledged.
        if (sameJson(row.rooming, rooming)) return yield* encounterView(row);
        if (row.revision !== input.expectedRevision) return yield* stale();
        const next: EncounterRow = {
          ...row,
          rooming,
          revision: row.revision + 1,
          updatedAt: yield* nowIso,
        };
        yield* updateEncounter(next);
        return yield* encounterView(next);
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
        const summary = summarize(yield* recordState(row.organizationId, row.subject), row.subject);
        const rooming = { ...row.rooming, vitals: vitalsView(row.rooming.vitals) };
        const sourceLabels = new Set(row.documentation.sourceLabels);
        const sourceVersionIds = new Set(row.documentation.sourceVersionIds);
        const inherit = (labels: readonly ClinicianLabel[], versions: readonly VersionId[]) => {
          for (const label of labels) sourceLabels.add(label);
          for (const v of versions) sourceVersionIds.add(v);
        };
        const [first, ...rest] = row.documentation.sections.map((section) => {
          const text = template?.sections.find((s) => s.key === section.key)?.defaultText;
          return !section.text && text
            ? {
                ...section,
                text: expandSmartText(text, { summary, rooming, inherit, phrases: template?.phrases ?? [] }),
              }
            : section;
        });
        if ([first, ...rest].some((s) => s && s.text.length > 20_000))
          return yield* invalid("Expanded template exceeds 20,000 characters in one section. Shorten the template.");
        const sections =
          first && first.text.trim() === ""
            ? [{ ...first, text: row.rooming.chiefComplaint }, ...rest]
            : first
              ? [first, ...rest]
              : [];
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
        return yield* encounterView(next);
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
        const sourceVersionIds = [
          ...new Set([...(row.documentation.sourceVersionIds ?? []), ...(input.documentation.sourceVersionIds ?? [])]),
        ];
        // Newly cited versions are checked too, so a citation withdrawn since it was copied is refused unsaved.
        const currentSources = yield* checkDraftSources({
          ...row,
          documentation: {
            ...row.documentation,
            sourceVersionIds,
            problemUpdates: input.documentation.problemUpdates,
            medicationChanges: input.documentation.medicationChanges,
          },
        });
        if (
          input.documentation.problemUpdates.some((p) => currentSources.wrong.has(p.recordId)) ||
          input.documentation.medicationChanges.some((m) => m.action === "stop" && currentSources.wrong.has(m.recordId))
        )
          return yield* conflict("A chart entry was withdrawn. Review the visit again.");
        if (currentSources.blocked)
          return yield* conflict("A copied chart source was withdrawn. Discard the copied text or start a clean note.");
        const documentation: DocumentationView = {
          ...input.documentation,
          sourceVersionIds,
          sourceLabels: [
            ...new Set([...(row.documentation.sourceLabels ?? []), ...(input.documentation.sourceLabels ?? [])]),
          ],
        };
        if (!documentation.templateId || !(yield* templateById(row.organizationId, documentation.templateId)))
          return yield* conflict("Select a clinic note template.");
        if (row.status === "in_progress" && sameJson(row.documentation, documentation))
          return yield* encounterView(row);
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
        return yield* encounterView(next);
      }),
    );
  });

/** A withdrawn source cannot be removed independently of the text it supplied. */
export const resetDocumentation = (c: ClinicianPrincipal, encounterId: string, expectedRevision: number) =>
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
        const at = yield* nowIso;
        const next: EncounterRow = {
          ...row,
          rooming: withoutWrongPatientItems(row.rooming, sources.wrong),
          documentation: emptyDocumentation((yield* resolveTemplate(row)) ?? BUILTIN_SOAP_TEMPLATE),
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
          details: { encounterId, previousRevision: row.revision },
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
        return yield* encounterView(next);
      }),
    );
  });

// ── Longitudinal records ────────────────────────────────────────────────

interface RecordState {
  readonly versions: readonly RecordVersion[];
  /** Current, non-retracted head of each record. */
  readonly active: Map<string, RecordVersion>;
  readonly retracted: Set<string>;
  readonly assertions: readonly StoredStatusAssertion[];
}

const isRetracted = (v: RecordVersion, assertions: readonly StoredStatusAssertion[]) =>
  assertions.some(
    ({ assertion: { body } }) =>
      body.recordId === v.header.body.recordId &&
      (body.status === "retracted-wrong-patient" ||
        (body.status === "entered-in-error" && body.versionId === v.header.body.versionId)),
  );

const recordState = (org: string, subject: string) =>
  Effect.gen(function* () {
    const versions = yield* listVersions(org, subject);
    const assertions = yield* listStatusAssertions(org, subject);
    const active = new Map<string, RecordVersion>();
    const retracted = new Set<string>();
    for (const head of chainHeads(versions)) {
      if (isRetracted(head, assertions)) retracted.add(head.header.body.recordId);
      else active.set(head.header.body.recordId, head);
    }
    return { versions, active, retracted, assertions } satisfies RecordState;
  });

const NKA_CODE = { system: "http://snomed.info/sct", code: "716186003", display: "No known allergy" } as const;
const isNka = (v: RecordVersion) => v.content.code?.system === NKA_CODE.system && v.content.code.code === NKA_CODE.code;

const activeRecord = (v: RecordVersion): ActiveRecord => {
  const { title, code, clinicalStatus, text, effectiveAt } = v.content;
  return {
    recordId: v.header.body.recordId,
    versionId: v.header.body.versionId,
    category: v.header.body.category,
    title,
    ...(code ? { code } : {}),
    ...(clinicalStatus ? { clinicalStatus } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(effectiveAt !== undefined ? { effectiveAt } : {}),
    signedOffAt: v.header.body.signedOffAt,
  };
};

const retractionView = (a: StoredStatusAssertion): RecordRetraction => ({
  id: a.id,
  recordId: a.assertion.body.recordId,
  versionId: a.assertion.body.status === "entered-in-error" ? a.assertion.body.versionId : null,
  status: a.assertion.body.status,
  reason: a.reason,
  issuedAt: a.assertion.body.issuedAt,
});

const isActiveStatus = (v: RecordVersion) => (v.content.clinicalStatus ?? "active") === "active";

// LOINC codes of the vital signs captured at rooming.
const VITAL_CODES: Record<keyof Vitals | "bmi", { code: string; display: string; unit: string }> = {
  systolicMmHg: { code: "8480-6", display: "Systolic blood pressure", unit: "mm[Hg]" },
  diastolicMmHg: { code: "8462-4", display: "Diastolic blood pressure", unit: "mm[Hg]" },
  heartRateBpm: { code: "8867-4", display: "Heart rate", unit: "/min" },
  temperatureC: { code: "8310-5", display: "Body temperature", unit: "Cel" },
  respiratoryRate: { code: "9279-1", display: "Respiratory rate", unit: "/min" },
  spo2Pct: { code: "59408-5", display: "Oxygen saturation by pulse oximetry", unit: "%" },
  heightCm: { code: "8302-2", display: "Body height", unit: "cm" },
  weightKg: { code: "29463-7", display: "Body weight", unit: "kg" },
  bmi: { code: "39156-5", display: "Body mass index", unit: "kg/m2" },
};
const LOINC = "http://loinc.org";

const vitalsComponents = (v: Vitals): ObservationComponent[] => {
  const view = vitalsView(v);
  return (Object.keys(VITAL_CODES) as (keyof typeof VITAL_CODES)[]).flatMap((k) => {
    const value = view[k];
    if (value === undefined || value === null) return [];
    const c = VITAL_CODES[k];
    return [{ code: { system: LOINC, code: c.code, display: c.display }, value, unit: c.unit }];
  });
};

const vitalsFromComponents = (components: readonly ObservationComponent[]): Vitals => {
  const out: Record<string, number> = {};
  for (const [key, def] of Object.entries(VITAL_CODES)) {
    if (key === "bmi") continue;
    const found = components.find((c) => c.code.system === LOINC && c.code.code === def.code);
    if (found) out[key] = found.value;
  }
  return out as Vitals;
};

/** The patient's current problems, medications, allergies, latest vitals and recent results. */
export const summarize = (state: RecordState, subject: Subject): ClinicalSummary => {
  const heads = [...state.active.values()];
  const by = (category: CategoryId) =>
    heads
      .filter((v) => v.header.body.category === category)
      .sort((a, b) => b.header.body.signedOffAt.localeCompare(a.header.body.signedOffAt));
  const allergyHeads = by("allergies").filter(isActiveStatus);
  const allergies = allergyHeads.filter((v) => !isNka(v));
  const measured = (v: RecordVersion) => {
    const date = v.content.effectiveAt;
    return date && Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : v.header.body.signedOffAt;
  };
  const vitals = by("vitals")
    .sort((a, b) => measured(b).localeCompare(measured(a)))
    .find((v) => {
      const values = vitalsFromComponents(v.content.components ?? []);
      return Object.keys(values).length > 0 && Schema.is(Vitals)(values);
    });
  const problems = by("conditions").filter(isActiveStatus);
  const medications = by("medications").filter(isActiveStatus);
  const results = by("results").slice(0, 10);
  const labels = (records: RecordVersion[]) => [...new Set(records.flatMap((v) => v.header.body.labels))];
  return {
    subject,
    smartVersions: {
      ".problems": problems.map((v) => v.header.body.versionId),
      ".meds": medications.map((v) => v.header.body.versionId),
      ".allergies": (allergies.length ? allergies : allergyHeads).map((v) => v.header.body.versionId),
      ".results": results.map((v) => v.header.body.versionId),
      ".vitals": vitals ? [vitals.header.body.versionId] : [],
    },
    smartLabels: {
      ".problems": labels(problems),
      ".meds": labels(medications),
      ".allergies": labels(allergies.length ? allergies : allergyHeads),
      ".results": labels(results),
      ".vitals": vitals?.header.body.labels ?? [],
    },
    problems: problems.map(activeRecord),
    medications: medications.map(activeRecord),
    allergies: allergies.map(activeRecord),
    noKnownAllergies: allergies.length === 0 && allergyHeads.some(isNka),
    latestVitals: vitals
      ? {
          vitals: vitalsView(vitalsFromComponents(vitals.content.components ?? [])),
          recordedAt: measured(vitals),
        }
      : null,
    recentResults: results.map(activeRecord),
    retractions: state.assertions.map(retractionView),
  };
};

export const clinicalSummary = (
  c: ClinicianPrincipal,
  subject: string,
): Effect.Effect<ClinicalSummary, Forbidden | NotFound | SqlError, Services> =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const patient = yield* getPatient(c.organizationId, subject);
        if (!patient) return yield* notFound("Patient");
        const state = yield* recordState(c.organizationId, subject);
        yield* appendAudit(c.organizationId, {
          type: "chart-viewed",
          at: yield* nowIso,
          actor: actorOf(c),
          subject: patient.subject,
          details: {
            view: "clinical-summary",
            versionIds: [...state.active.values()].map((v) => v.header.body.versionId),
          },
        });
        return summarize(state, patient.subject);
      }),
    );
  });

interface Publication {
  readonly recordId: RecordId;
  readonly previous: RecordVersion | null;
  readonly category: CategoryId;
  readonly labels: readonly ClinicianLabel[];
  readonly content: RecordContent;
}

/** Signs, stores and feeds one record version. Callers hold the organization transaction. */
const publish = (c: ClinicianPrincipal, subject: Subject, p: Publication, authoredAt: string, at: string) =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const { nodeId } = yield* NodeIdentity;
    const org = yield* getHostedOrganization(c.organizationId);
    const prevLabels = p.previous?.header.body.labels ?? [];
    const headerBody: RecordVersionHeader = {
      type: "record-version",
      recordId: p.recordId,
      versionId: VersionId.make(newId()),
      previousVersionId: p.previous?.header.body.versionId ?? null,
      organizationId: org.id,
      nodeId,
      subject,
      author: { clinicianId: c.clinicianId, role: c.role },
      authoredAt,
      signedOffAt: at,
      category: p.category,
      // A new version never drops a sensitivity label its predecessor carried.
      labels: labelsAtSignOff(p.category, [...new Set([...prevLabels, ...p.labels])]),
      taxonomyVersion: TAXONOMY_VERSION,
      contentHash: contentHash(crypto, p.content),
    };
    const header = yield* signAsOrganization(org.id, headerBody);
    const version: RecordVersion = { header, content: p.content };
    yield* insertVersion(version);
    yield* appendFeed(org.id, subject, "record-version", version, at, {
      signedBytes: signingInput(headerBody),
      signatures: header.signatures,
    });
    yield* appendAudit(org.id, {
      type: "record-signed-off",
      at,
      actor: actorOf(c),
      subject,
      details: {
        recordId: headerBody.recordId,
        versionId: headerBody.versionId,
        category: headerBody.category,
        previousVersionId: headerBody.previousVersionId,
      },
    });
    return version;
  });

const newRecord = (category: CategoryId, labels: readonly ClinicianLabel[], content: RecordContent): Publication => ({
  recordId: RecordId.make(newId()),
  previous: null,
  category,
  labels,
  content,
});

// ── Sign-off ────────────────────────────────────────────────────────────

const renderNote = (row: EncounterRow, state: RecordState): string => {
  const d = row.documentation;
  const r = row.rooming;
  const parts: string[] = [];
  if (r.chiefComplaint.trim()) parts.push(`Chief complaint: ${r.chiefComplaint.trim()}`);
  const vitals = formatVitals(vitalsView(r.vitals));
  if (vitals) parts.push(`Vitals: ${vitals}`);
  for (const s of d.sections) if (s.text.trim()) parts.push(`## ${s.title}\n${s.text.trim()}`);
  if (d.diagnoses.length > 0) {
    parts.push(
      `## Diagnoses\n${d.diagnoses
        .map(
          (x) =>
            `- ${x.title} (${x.code.system === "http://hl7.org/fhir/sid/icd-10" ? "ICD-10 " : ""}${x.code.code})${x.primary ? " [primary]" : ""}`,
        )
        .join("\n")}`,
    );
  }
  const medRec = r.medicationReconciliation.filter((m) => m.status !== "taking");
  if (medRec.length > 0) {
    parts.push(
      `## Medication reconciliation\n${medRec.map((m) => `- ${state.active.get(m.recordId)?.content.title ?? ""}: ${m.status}${m.note ? ` — ${m.note}` : ""}`).join("\n")}`,
    );
  }
  for (const o of d.orders ?? []) parts.push(`${o.kind}: ${o.title} — ${o.instructions}`);
  if (d.carePlan.trim()) parts.push(`## Care plan\n${d.carePlan.trim()}`);
  return parts.join("\n\n");
};

const withoutWrongPatientItems = (rooming: RoomingInput, wrong: ReadonlySet<string>): RoomingInput => ({
  ...rooming,
  medicationReconciliation: rooming.medicationReconciliation.filter((item) => !wrong.has(item.recordId)),
  allergyReview: {
    ...rooming.allergyReview,
    items: rooming.allergyReview.items.filter((item) => !wrong.has(item.recordId)),
  },
});

const withoutWrongPatientUpdates = (doc: DocumentationView, wrong: ReadonlySet<string>): DocumentationView => ({
  ...doc,
  problemUpdates: doc.problemUpdates.filter((p) => !wrong.has(p.recordId)),
  medicationChanges: doc.medicationChanges.filter((m) => m.action === "start" || !wrong.has(m.recordId)),
});

const inspectSources = (row: EncounterRow, state: RecordState) => {
  const wrong = new Set<RecordId>();
  const erroneous = new Set<VersionId>();
  for (const {
    assertion: { body },
  } of state.assertions) {
    if (body.status === "retracted-wrong-patient") wrong.add(body.recordId);
    else erroneous.add(body.versionId);
  }
  const required = new Set(row.documentation.sourceVersionIds);
  const labels = new Set<ClinicianLabel>();
  for (const version of state.versions) {
    const h = version.header.body;
    if (!required.has(h.versionId) || wrong.has(h.recordId) || erroneous.has(h.versionId)) continue;
    required.delete(h.versionId);
    for (const label of h.labels) labels.add(label);
  }
  return { wrong, blocked: required.size > 0, labels };
};

const checkDraftSources = (row: EncounterRow) =>
  Effect.gen(function* () {
    if (!row.documentation.sourceVersionIds?.length && !chartReferences(row).length)
      return { wrong: new Set<RecordId>(), blocked: false };
    return inspectSources(row, yield* recordState(row.organizationId, row.subject));
  });

const resolveTemplate = (row: EncounterRow) => templateById(row.organizationId, row.documentation.templateId);

/**
 * Everything sign-off would publish, or what blocks it. Chart changes must name current,
 * non-retracted records of the right category for this patient.
 */
const planSignOff = (row: EncounterRow, template: NoteTemplate | null, state: RecordState) => {
  const missing = signOffBlockers(row.rooming, row.documentation, template);
  const sources = inspectSources(row, state);
  if (sources.blocked) missing.push("withdrawn-source");
  if (!template) missing.push("template");
  if (row.status !== "in_progress") missing.push("documentation");
  if (!row.roomedAt) missing.push("rooming");
  const d = row.documentation;
  const r = row.rooming;
  // Visit-wide sensitivity labels follow every published output, including prescriptions.
  const labels = d.labels;
  const pubs: Publication[] = [];
  const head = (recordId: string, category: CategoryId, what: string) => {
    const v = state.active.get(recordId);
    if (!v || v.header.body.category !== category) {
      missing.push(`${what}:${recordId}`);
      return undefined;
    }
    return v;
  };
  const effectiveAt = row.arrivedAt;
  const base = { encounterId: row.id, effectiveAt };

  const medicationLabels = r.medicationReconciliation.flatMap((m) =>
    m.status === "taking" ? [] : (state.active.get(m.recordId)?.header.body.labels ?? []),
  );
  const note = renderNote(row, state);
  if (note.length > 50_000) missing.push("note-too-long");
  pubs.push(
    newRecord("encounters", [...labels, ...sources.labels, ...(d.sourceLabels ?? []), ...medicationLabels], {
      title: row.visitType ? `Visit note — ${row.visitType}` : "Visit note",
      text: note || "(empty)",
      ...base,
    }),
  );

  const components = vitalsComponents(r.vitals);
  if (components.length > 0) {
    pubs.push(
      newRecord("vitals", labels, {
        title: "Vital signs",
        text: formatVitals(vitalsView(r.vitals)),
        components,
        encounterId: row.id,
        effectiveAt: row.roomedAt ?? row.arrivedAt,
      }),
    );
  }

  for (const dx of d.diagnoses.filter((x) => x.addToProblemList)) {
    pubs.push(newRecord("conditions", labels, { title: dx.title, code: dx.code, clinicalStatus: "active", ...base }));
  }
  for (const u of d.problemUpdates) {
    const v = head(u.recordId, "conditions", "problem");
    if (!v || v.content.clinicalStatus === u.clinicalStatus) continue;
    pubs.push({
      recordId: v.header.body.recordId,
      previous: v,
      category: "conditions",
      labels,
      content: {
        ...v.content,
        clinicalStatus: u.clinicalStatus,
        ...(u.note ? { text: u.note } : {}),
        encounterId: row.id,
      },
    });
  }

  // Medications: rooming reconciliation "stopped" and documented stops end the medication; starts add one.
  const stops = new Map<string, string | undefined>();
  for (const m of r.medicationReconciliation) {
    if (m.status === "stopped")
      stops.set(m.recordId, m.note ? `Patient reports stopped: ${m.note}` : "Patient reports stopped");
    else head(m.recordId, "medications", "medication");
  }
  for (const m of d.medicationChanges) {
    if (m.action === "stop") stops.set(m.recordId, m.reason ? `Stopped: ${m.reason}` : "Stopped");
    else {
      pubs.push(
        newRecord("medications", labels, {
          title: m.title,
          ...(m.code ? { code: m.code } : {}),
          ...(m.instructions ? { text: m.instructions } : {}),
          clinicalStatus: "active",
          ...base,
        }),
      );
    }
  }
  for (const [recordId, text] of stops) {
    const v = head(recordId, "medications", "medication");
    if (!v || v.content.clinicalStatus === "inactive") continue;
    pubs.push({
      recordId: v.header.body.recordId,
      previous: v,
      category: "medications",
      labels,
      content: { ...v.content, clinicalStatus: "inactive", ...(text ? { stopReason: text } : {}), encounterId: row.id },
    });
  }

  // Allergies.
  const review = r.allergyReview;
  const activeAllergies = [...state.active.values()].filter(
    (v) => v.header.body.category === "allergies" && isActiveStatus(v),
  );
  const resolved = new Set<string>();
  for (const item of review.items) {
    const v = head(item.recordId, "allergies", "allergy");
    if (!v || item.status !== "resolved") continue;
    resolved.add(item.recordId);
    if (v.content.clinicalStatus === "resolved") continue;
    pubs.push({
      recordId: v.header.body.recordId,
      previous: v,
      category: "allergies",
      labels,
      content: { ...v.content, clinicalStatus: "resolved", encounterId: row.id },
    });
  }
  const remainingReal = activeAllergies.filter((v) => !isNka(v) && !resolved.has(v.header.body.recordId));
  if (review.state === "no-known-allergies") {
    if (remainingReal.length > 0 || review.added.length > 0) missing.push("allergy-review");
    else if (!activeAllergies.some(isNka)) {
      pubs.push(
        newRecord("allergies", labels, {
          title: "No known allergies",
          code: NKA_CODE,
          clinicalStatus: "active",
          ...base,
        }),
      );
    }
  } else {
    for (const a of review.added) {
      const text = [a.reaction && `Reaction: ${a.reaction}`, a.severity && `Severity: ${a.severity}`]
        .filter(Boolean)
        .join(". ");
      pubs.push(
        newRecord("allergies", labels, {
          title: a.title,
          ...(a.code ? { code: a.code } : {}),
          ...(text ? { text } : {}),
          clinicalStatus: "active",
          ...base,
        }),
      );
    }
    // A recorded allergy ends an earlier No Known Allergies statement.
    if (review.added.length > 0) {
      for (const v of activeAllergies.filter(isNka)) {
        pubs.push({
          recordId: v.header.body.recordId,
          previous: v,
          category: "allergies",
          labels,
          content: { ...v.content, clinicalStatus: "inactive", encounterId: row.id },
        });
      }
    }
  }

  for (const order of d.orders ?? []) {
    if (!order.title.trim() || !order.instructions.trim()) missing.push("order");
    const prescription = order.kind === "prescription";
    pubs.push(
      newRecord(prescription ? "medications" : "care-plan", labels, {
        ...base,
        order,
        title: order.title,
        text: `${order.kind}: ${order.instructions}`,
        ...(prescription ? { clinicalStatus: "active" as const } : {}),
      }),
    );
  }
  for (const p of d.procedures) {
    pubs.push(
      newRecord("procedures", labels, {
        title: p.title,
        ...(p.code ? { code: p.code } : {}),
        encounterId: row.id,
        effectiveAt: p.performedAt ?? effectiveAt,
      }),
    );
  }
  if (d.carePlan.trim()) {
    // Source provenance is kept per visit, so a care plan is labelled as if it holds cited text.
    pubs.push(
      newRecord("care-plan", [...labels, ...sources.labels, ...(d.sourceLabels ?? [])], {
        title: "Care plan",
        text: d.carePlan.trim(),
        ...base,
      }),
    );
  }
  if (new Set(pubs.map((p) => p.recordId)).size !== pubs.length) missing.push("duplicate-record-update");
  return { missing: [...new Set(missing)], pubs };
};

// Reconciliations without a successor still depend on the reviewed chart version.
const chartReferences = (row: EncounterRow) => [
  ...row.rooming.medicationReconciliation,
  ...row.rooming.allergyReview.items,
  ...row.documentation.problemUpdates,
  ...row.documentation.medicationChanges.filter((m) => m.action === "stop"),
];
const changedReferences = (row: EncounterRow, state: RecordState) =>
  chartReferences(row).filter(({ recordId, versionId }) => {
    const current = state.active.get(recordId);
    return !current || !isActiveStatus(current) || current.header.body.versionId !== versionId;
  });

export const validateEncounter = (
  c: ClinicianPrincipal,
  encounterId: string,
): Effect.Effect<SignValidation, Forbidden | NotFound | SqlError, Services> =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgRead(
      c.organizationId,
      Effect.gen(function* () {
        const row = yield* getEncounter(c.organizationId, encounterId);
        if (!row) return yield* notFound("Encounter");
        if (yield* isMisfiled(row)) return yield* notFound("Visit retracted as wrong patient");
        const state = yield* recordState(row.organizationId, row.subject);
        if (inspectSources(row, state).blocked) return { ok: false, missing: ["withdrawn-source"] };
        const { missing } = planSignOff(row, yield* resolveTemplate(row), state);
        for (const ref of changedReferences(row, state)) missing.push(`chart:${ref.recordId}`);
        return { ok: missing.length === 0, missing };
      }),
    );
  });

/**
 * Signs the encounter: in one transaction the note is locked and every structured output is
 * published as a signed record version into the patient's longitudinal record and feed.
 */
export const signEncounter = (
  c: ClinicianPrincipal,
  encounterId: string,
  expectedRevision: number,
  reviewedVersions: readonly VersionId[] = [],
): Effect.Effect<
  SignedEncounter,
  Forbidden | NotFound | Conflict | Invalid | SqlError | OrgSignerError,
  SigningServices
> =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const row = yield* getEncounter(c.organizationId, encounterId, { lock: true });
        if (!row) return yield* notFound("Encounter");
        if (row.status === "signed") return yield* conflict("This encounter is already signed");
        if (!isOpen(row)) return yield* conflict(`This encounter is ${row.status} and cannot be signed`);
        if (row.revision !== expectedRevision) return yield* stale();
        const state = yield* recordState(row.organizationId, row.subject);
        if (inspectSources(row, state).blocked)
          return yield* invalid("Start a clean note after a source was withdrawn.", { missing: ["withdrawn-source"] });
        if (changedReferences(row, state).length)
          return yield* conflict("Chart entry changed. Refresh and review the visit before signing.");
        const { missing, pubs } = planSignOff(row, yield* resolveTemplate(row), state);
        if (missing.length > 0) return yield* invalid("This encounter is not ready to sign", { missing });
        const at = yield* nowIso;
        const reviewed = new Set(reviewedVersions);
        if (chartReferences(row).some((r) => !reviewed.has(r.versionId)))
          return yield* conflict("Review the current chart entries before signing.");
        const published: RecordVersion[] = [];
        for (const p of pubs) published.push(yield* publish(c, row.subject, p, row.startedAt ?? row.arrivedAt, at));
        const next: EncounterRow = {
          ...row,
          status: "signed",
          documentation: { ...row.documentation, sourceLabels: published[0]?.header.body.labels ?? [] },
          signedAt: at,
          signedBy: c.clinicianId,
          signedByRole: c.role,
          clinicianId: row.clinicianId ?? c.clinicianId,
          startedAt: row.startedAt ?? at,
          publishedVersionIds: published.map((v) => v.header.body.versionId),
          revision: row.revision + 1,
          updatedAt: at,
        };
        yield* updateEncounter(next);
        yield* appendAudit(c.organizationId, {
          type: "encounter-signed",
          at,
          actor: actorOf(c),
          subject: row.subject,
          details: { encounterId: row.id, role: c.role, versionIds: next.publishedVersionIds },
        });
        return { encounter: yield* encounterView(next), published };
      }),
    );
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
          const { recordId, versionId, createdAt } = existing;
          return {
            id,
            encounterId,
            text,
            recordId,
            versionId,
            createdAt,
            author: { clinicianId: c.clinicianId, displayName: c.displayName, role: existing.authorRole },
          };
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
        yield* insertAddendum({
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
        });
        yield* appendAudit(c.organizationId, {
          type: "encounter-addendum-added",
          at,
          actor: actorOf(c),
          subject: row.subject,
          details: { encounterId: row.id, addendumId: id, versionId: version.header.body.versionId },
        });
        return {
          id,
          encounterId: row.id,
          text,
          author: { clinicianId: c.clinicianId, displayName: c.displayName, role: c.role },
          createdAt: at,
          recordId: version.header.body.recordId,
          versionId: version.header.body.versionId,
        };
      }),
    );
  });

// ── Corrections & retractions ───────────────────────────────────────────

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
): Effect.Effect<RecordVersion, Forbidden | NotFound | Conflict | SqlError | OrgSignerError, SigningServices> =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const { head, assertions } = yield* loadRecord(c, recordId);
        const h = head.header.body;
        if (h.category === "vitals" && !Schema.is(Vitals)(vitalsFromComponents(input.content.components ?? [])))
          return yield* conflict("Corrected measurements are outside the supported range.");
        if (h.category === "encounters") return yield* conflict("Signed notes are amended with an addendum");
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
          { recordId: h.recordId, previous: head, category: h.category, labels: input.labels, content: input.content },
          at,
          at,
        );
        yield* appendAudit(c.organizationId, {
          type: "record-corrected",
          at,
          actor: actorOf(c),
          subject: h.subject,
          details: {
            recordId: h.recordId,
            versionId: version.header.body.versionId,
            previousVersionId: h.versionId,
            reason: input.reason,
          },
        });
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
      subject: subject,
      reason: reason,
      actorId: c.clinicianId,
    });
    yield* appendFeed(body.organizationId, subject, "status-assertion", assertion, at, {
      signedBytes: signingInput(body),
      signatures: assertion.signatures,
    });
    yield* appendAudit(c.organizationId, {
      type: "record-retracted",
      at,
      actor: actorOf(c),
      subject: subject,
      details: {
        recordId: body.recordId,
        status: body.status,
        versionId: body.status === "entered-in-error" ? body.versionId : null,
      },
    });
    return retractionView({ id, assertion, signedBytes: signingInput(body), reason: reason });
  });

// Wrong-patient assertions cover whole chains. A primary note owns its visit's
// publications. A later note that copied one of them owns only its own text and
// addenda for this purpose, leaving independent results of that visit intact.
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
    // Only the original visit loses all of its publications. Later visits lose
    // the note and its addenda only when content from an affected chain was copied.
    const dependents = new Map<RecordId, Set<RecordId>>();
    const edge = (from: RecordId, to: RecordId) => {
      const targets = dependents.get(from) ?? new Set<RecordId>();
      targets.add(to);
      dependents.set(from, targets);
    };
    for (const { encounter: e } of visits) {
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
    const primaryByVisit = new Map(visits.map(({ encounter: e }) => [e.id, e.publishedVersionIds[0]]));
    for (const v of versions) {
      const h = v.header.body;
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
    for (const { encounter: e } of visits) {
      const [primary, ...outputs] = e.publishedVersionIds;
      const note = primary && byVersion.get(primary);
      if (!note) continue;
      for (const id of outputs) {
        const v = versionById.get(id);
        if (!v || v.header.body.previousVersionId !== null) continue;
        if (rendered.has(v.header.body.category) || v.content.order) edge(v.header.body.recordId, note);
      }
    }
    // Set iteration visits newly added records and terminates even on cycles.
    for (const source of affected) for (const target of dependents.get(source) ?? []) affected.add(target);
    // Staged chart actions are not publications. Remove withdrawn references from
    // open drafts and advance the revision so another editor cannot restore them.
    for (const { encounter: e } of visits) {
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
