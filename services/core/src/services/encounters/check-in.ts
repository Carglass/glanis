import { type CheckInSource, type Conflict, EMPTY_ROOMING, type NotFound } from "@glanis/api-contract";
import { type AuditActor, type ClinicianId, newId, type OrganizationId, type Subject } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";
import { conflict, notFound } from "../../errors";
import { appendAudit } from "../../repos/audit";
import {
  type EncounterRow,
  getEncounterByAppointment,
  getStaff,
  insertEncounter,
  type StaffRow,
} from "../../repos/encounters";
import { getPatient, type Patient } from "../../repos/patients";
import type { Services } from "./context";
import { defaultTemplate, emptyDocumentation, templateById } from "./templates";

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
  /**
   * Set only when the caller inserted the appointment in this same transaction: no encounter can exist
   * for it yet, and these are the rows the caller read for it, so none of the three is queried again.
   */
  readonly newAppointment?: {
    readonly patient: Pick<Patient, "displayName">;
    readonly clinician: Pick<StaffRow, "active" | "role">;
  };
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
    if (input.appointmentId !== null && !input.newAppointment) {
      const existing = yield* getEncounterByAppointment(org, input.appointmentId);
      if (existing) return { encounterId: existing.id, created: false };
    }
    const patient = input.newAppointment?.patient ?? (yield* getPatient(org, input.subject));
    if (!patient) return yield* notFound("Patient");
    if (input.clinicianId !== null) {
      const staff =
        input.newAppointment?.clinician ?? (yield* getStaff(org, [input.clinicianId])).get(input.clinicianId);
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
      subject: input.subject,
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
      subject: input.subject,
      details: { encounterId: row.id, appointmentId: input.appointmentId, source: input.source },
    });
    return { encounterId: row.id, created: true };
  });
