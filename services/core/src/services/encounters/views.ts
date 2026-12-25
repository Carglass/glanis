import {
  type Addendum,
  BUILTIN_SOAP_TEMPLATE,
  EMPTY_ROOMING,
  type Encounter,
  type EncounterSummary,
  type Forbidden,
  type NotFound,
  type StaffRef,
  type TrackerRow,
  vitalsView,
  withoutWrongPatientItems,
} from "@glanis/api-contract";
import type { ClinicianId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";
import { notFound } from "../../errors";
import { appendAudit } from "../../repos/audit";
import {
  type AddendumRow,
  type EncounterRow,
  type EncounterSummaryRow,
  type EncounterViewRow,
  getEncounterForView,
  getStaff,
  listAddenda,
  listOpenEncounterSummaries,
  listPatientEncounterSummaries,
  type StaffRow,
} from "../../repos/encounters";
import { getPatient } from "../../repos/patients";
import { type ClinicianPrincipal, nowIso, nowMillis, orgRead, orgTransaction } from "../context";
import { requireCurrentActor } from "../staff-authority";
import type { RecordState } from "./chart";
import { actorOf, CLINICAL, isOpen, requireRole, type Services, TRACKER } from "./context";
import { checkDraftSources, inspectSources, withoutWrongPatientUpdates } from "./sources";
import { emptyDocumentation, resolveTemplate } from "./templates";

const staffRef = (staff: Map<string, StaffRow>, id: string | null, role?: string | null): StaffRef | null => {
  if (id === null) return null;
  const s = staff.get(id);
  return { clinicianId: id as ClinicianId, displayName: s?.displayName ?? id, role: role ?? s?.role ?? "" };
};

export interface EncounterViewPreload {
  readonly patient?: EncounterViewRow["patient"];
  readonly state?: RecordState;
  readonly addenda?: readonly AddendumRow[];
}

export const encounterView = (row: EncounterRow, preload: EncounterViewPreload = {}) =>
  Effect.gen(function* () {
    const org = row.organizationId;
    const patient = preload.patient ?? (yield* getPatient(org, row.subject));
    if (!patient) return yield* Effect.die(new Error(`encounter ${row.id} has no patient`));
    // Only signed encounters can carry addenda.
    const addenda =
      preload.addenda ?? (row.status === "signed" ? yield* listAddenda(org, { encounterId: row.id }) : []);
    const staff = yield* getStaff(
      org,
      [row.clinicianId, row.signedBy, row.cancelledBy, ...addenda.map((a) => a.authorId)].filter(
        (x): x is ClinicianId => x !== null,
      ),
    );
    const sources = preload.state ? inspectSources(row, preload.state) : yield* checkDraftSources(row);
    const blocked = row.status !== "signed" && sources.blocked;
    // Provenance stays in the database. Clients submit only new citations on subsequent edits.
    const { sourceVersionIds: _stored, carePlanSourceVersionIds: _plan, ...visible } = row.documentation;
    const documentation = withoutWrongPatientUpdates(visible, sources.wrong);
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
      ...(blocked ? { requiresNoteReset: true, withdrawnRecordIds: [...sources.wrong] } : {}),
      ...(blocked && sources.planOnly && isOpen(row) ? { canRemoveWithdrawnPlan: true } : {}),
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

const summaryRows = (rows: readonly EncounterSummaryRow[]) =>
  Effect.gen(function* () {
    const org = rows[0]?.organizationId;
    const staff = org
      ? yield* getStaff(
          org,
          rows.map((r) => r.clinicianId).filter((x): x is ClinicianId => x !== null),
        )
      : new Map<string, StaffRow>();
    return rows.map(
      (e): EncounterSummary => ({
        misfiled: e.misfiled,
        id: e.id,
        subject: e.subject,
        patientName: e.patientName,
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
    const rows = yield* orgRead(
      c.organizationId,
      Effect.flatMap(listOpenEncounterSummaries(c.organizationId), summaryRows),
    );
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
        return yield* summaryRows(yield* listPatientEncounterSummaries(c.organizationId, subject));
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
        const found = yield* getEncounterForView(c.organizationId, encounterId);
        if (!found) return yield* notFound("Encounter");
        if (found.misfiled) return yield* notFound("Visit retracted as wrong patient");
        const row = found.encounter;
        yield* appendAudit(c.organizationId, {
          type: "chart-viewed",
          at: yield* nowIso,
          actor: actorOf(c),
          subject: row.subject,
          details: { encounterId: row.id },
        });
        return yield* encounterView(row, { patient: found.patient });
      }),
    );
  });
