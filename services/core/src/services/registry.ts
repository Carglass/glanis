import { Conflict } from "@glanis/api-contract";
import { newId, Subject } from "@glanis/domain";
import * as Effect from "effect/Effect";
import { conflict, invalid, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import * as repo from "../repos/patients";
import { type ClinicianPrincipal, nowIso, orgQuery, orgTransaction } from "./context";
import { requireCurrentActor } from "./staff-authority";

export const listPatients = (p: ClinicianPrincipal) =>
  Effect.map(orgQuery(p.organizationId, repo.listPatients(p.organizationId)), (patients) => ({ patients }));

type Demographics = typeof import("@glanis/api-contract").RegisterPatientInput.Type;

export const registerPatient = (p: ClinicianPrincipal, input: Demographics) => savePatient(p, input);

export const editPatient = (
  p: ClinicianPrincipal,
  subject: Subject,
  input: typeof import("@glanis/api-contract").EditPatientInput.Type,
) => savePatient(p, input, { subject, expectedRevision: input.expectedRevision });

// Serialize the match check with registration so concurrent requests cannot silently split a chart.
const savePatient = (
  p: ClinicianPrincipal,
  input: Demographics,
  edit?: { subject: Subject; expectedRevision: number },
) =>
  orgTransaction(
    p.organizationId,
    Effect.gen(function* () {
      yield* requireCurrentActor(p);
      const organizationId = p.organizationId;
      const subject = edit?.subject ?? Subject.make(newId());
      const previous = edit ? yield* repo.getPatient(organizationId, subject) : undefined;
      if (edit && !previous) return yield* notFound("Patient");
      if (edit && previous?.revision !== edit.expectedRevision)
        return yield* conflict("Registration changed. Refresh and review the new details.");
      const displayName = input.displayName.trim().replace(/\s+/g, " ");
      const birthDate = input.birthDate;
      const mrn = (input.mrn ?? previous?.mrn ?? newId().slice(0, 12)).trim();
      const phone = (input.phone ?? previous?.phone ?? "").trim();
      const email = (input.email ?? previous?.email ?? "").trim();
      if (!mrn || !displayName) return yield* invalid("Name and MRN cannot be blank.");
      if (email && !/^[^@\s]+@[^@\s]+$/.test(email)) return yield* invalid("Enter a valid email address.");
      const digits = phone.replace(/\D/g, "");
      if (phone && !digits) return yield* invalid("Enter a phone number.");
      const at = yield* nowIso;
      if (birthDate > at.slice(0, 10)) return yield* invalid("Date of birth cannot be in the future.");
      const patient = { organizationId, subject, displayName, birthDate, mrn, phone, email };
      const match = yield* repo.findPatientMatch(patient, digits);
      if (match?.sameMrn) return yield* conflict("MRN already assigned in this clinic.");
      if (match && !edit && !input.confirmDistinct)
        return yield* new Conflict({
          code: "possible_duplicate",
          message: `Possible duplicate. Review MRN ${match.mrn} before creating a separate chart.`,
        });
      if (edit) yield* repo.updatePatient(patient);
      else yield* repo.insertPatient({ ...patient, createdAt: at });
      yield* appendAudit(organizationId, {
        type: edit ? "patient-updated" : "patient-registered",
        at,
        actor: { kind: "clinician", id: p.clinicianId },
        subject,
        details: { duplicateAcknowledged: Boolean(match) && !edit },
      });
      return edit && previous
        ? {
            ...previous,
            displayName,
            birthDate,
            mrn,
            phone,
            email,
            revision: previous.revision + 1,
          }
        : {
            subject,
            displayName,
            birthDate,
            mrn,
            phone,
            email,
            revision: 1,
            linked: false,
            linkGeneration: null,
            deviceRevokedAt: null,
            createdAt: at,
          };
    }),
  );
