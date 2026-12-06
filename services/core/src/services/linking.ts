import type { Conflict, Invalid, NotFound } from "@glanis/api-contract";
import { Crypto, isValidPublicKey, type LinkStatement, newId, PublicKey, Subject } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { conflict, invalid, invalidLinkCode, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getHostedOrganization } from "../repos/organizations";
import {
  getLink,
  getPatient,
  insertLink,
  insertLinkCode,
  insertPatient,
  lockLinkCode,
  lookupLinkCodeOrg,
  markLinkCodeUsed,
  type Patient,
  patientKeyInUse,
} from "../repos/patients";
import { hashSecret, randomLinkCode, randomToken } from "../tokens";
import { type ClinicianPrincipal, NodeIdentity, nowIso, nowMillis, orgTransaction } from "./context";
import { signAsOrganization } from "./org-keys";

const LINK_CODE_TTL_MS = 15 * 60 * 1000;

const clinicianActor = (c: ClinicianPrincipal) => ({ kind: "clinician" as const, id: c.clinicianId });

/** Registers a patient and gives them a pseudonymous subject at this organization (ADR-0002 §6). */
export const registerPatient = (
  clinician: ClinicianPrincipal,
  input: { readonly displayName: string; readonly birthDate: string },
): Effect.Effect<Patient, SqlError, SqlClient.SqlClient | Crypto> => {
  const subject = Subject.make(newId());
  return orgTransaction(
    clinician.organizationId,
    Effect.gen(function* () {
      const at = yield* nowIso;
      yield* insertPatient({ organizationId: clinician.organizationId, subject, ...input, createdAt: at });
      yield* appendAudit(clinician.organizationId, {
        type: "patient-registered",
        at,
        actor: clinicianActor(clinician),
        subject,
        details: {},
      });
      return (yield* getPatient(clinician.organizationId, subject)) as Patient;
    }),
  );
};

/** A one-time link code, shown to the patient in person (ADR-0007 §2). */
export const issueLinkCode = (
  clinician: ClinicianPrincipal,
  subject: string,
): Effect.Effect<{ code: string; expiresAt: string }, NotFound | Conflict | SqlError, SqlClient.SqlClient | Crypto> =>
  orgTransaction(
    clinician.organizationId,
    Effect.gen(function* () {
      const crypto = yield* Crypto;
      const patient = yield* getPatient(clinician.organizationId, subject);
      if (!patient) return yield* notFound("Patient");
      if (patient.linked) return yield* conflict("Patient is already linked");
      const code = randomLinkCode(crypto);
      const nowMs = yield* nowMillis;
      const at = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + LINK_CODE_TTL_MS).toISOString();
      // The code is the only identity proof (ADR-0007 §2), so who issued it is audited.
      yield* insertLinkCode({
        codeHash: hashSecret(crypto, code),
        organizationId: clinician.organizationId,
        subject: patient.subject,
        expiresAt,
      });
      yield* appendAudit(clinician.organizationId, {
        type: "link-code-issued",
        at,
        actor: clinicianActor(clinician),
        subject: patient.subject,
        details: { expiresAt },
      });
      return { code, expiresAt };
    }),
  );

/** The patient app links with a code and a fresh per-organization key (ADR-0002 §6, ADR-0003 §2). */
export const linkDevice = (input: {
  readonly code: string;
  readonly patientKey: string;
}): Effect.Effect<
  {
    organization: {
      id: ReturnType<typeof PublicKey.make> extends never ? never : import("@glanis/domain").OrganizationId;
      name: string;
      publicKey: PublicKey;
    };
    nodeId: import("@glanis/domain").NodeId;
    subject: Subject;
    linkStatement: import("@glanis/domain").Signed<LinkStatement>;
    deviceToken: string;
  },
  Invalid | NotFound | Conflict | SqlError | OrgSignerError,
  SqlClient.SqlClient | Crypto | OrgSigner | NodeIdentity
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const { nodeId } = yield* NodeIdentity;
    // A well-formed ML-DSA-87 key: 2592 bytes, as canonical base64url (ADR-0009 §2).
    if (!isValidPublicKey(input.patientKey)) {
      return yield* invalid("Patient key is not a valid ML-DSA-87 public key");
    }
    const patientKey = PublicKey.make(input.patientKey);
    const patientKeyId = crypto.keyIdOf(patientKey);
    const codeHash = hashSecret(crypto, input.code.trim().toUpperCase());

    // Pre-organization lookup through narrow SECURITY DEFINER function (ADR-0008 §8).
    const codeRef = yield* lookupLinkCodeOrg(codeHash);
    if (!codeRef) return yield* invalidLinkCode();

    // Acquire audit head lock FIRST via orgTransaction (strict ADR-0006 §5 lock order).
    return yield* orgTransaction(
      codeRef.organizationId,
      Effect.gen(function* () {
        const code = yield* lockLinkCode(codeRef.organizationId, codeHash);
        const nowMs = yield* nowMillis;
        // One error for unknown, used and expired codes: no oracle for guessing.
        if (!code || code.used_at || new Date(code.expires_at).getTime() <= nowMs) {
          return yield* invalidLinkCode();
        }
        const organizationId = code.organization_id;
        const subject = code.subject;
        const at = new Date(nowMs).toISOString();
        if (yield* getLink(organizationId, subject)) return yield* conflict("Patient is already linked");
        if (yield* patientKeyInUse(patientKeyId)) {
          return yield* conflict("Patient keys are never reused across links");
        }
        const org = yield* getHostedOrganization(organizationId);
        const linkStatement = yield* signAsOrganization<LinkStatement>(organizationId, {
          type: "link-statement",
          organizationId,
          subject,
          patientKey,
          issuedAt: at,
        });
        const deviceToken = randomToken(crypto);
        yield* insertLink({
          organizationId,
          subject,
          patientKey,
          patientKeyId,
          linkStatement,
          deviceTokenHash: hashSecret(crypto, deviceToken),
          linkedAt: at,
        });
        yield* markLinkCodeUsed(organizationId, codeHash, at);
        yield* appendAudit(organizationId, {
          type: "patient-linked",
          at,
          actor: { kind: "patient", id: subject },
          subject,
          details: {},
        });
        return {
          organization: { id: org.id, name: org.name, publicKey: org.publicKey },
          nodeId,
          subject,
          linkStatement,
          deviceToken,
        };
      }),
    );
  });
