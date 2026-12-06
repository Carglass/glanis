import { isValidPublicKey, type LinkStatement, newId, PublicKey, type Signed, Subject, sign } from "@glanis/domain";
import { conflict, DomainError, invalid, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getHostedOrganization } from "../repos/organizations";
import {
  getLink,
  getPatient,
  insertLink,
  insertLinkCode,
  insertPatient,
  lockLinkCode,
  markLinkCodeUsed,
  type Patient,
  patientKeyInUse,
} from "../repos/patients";
import { hashSecret, randomLinkCode, randomToken } from "../tokens";
import { type ClinicianPrincipal, type NodeDeps, nowIso, orgTransaction } from "./context";

const LINK_CODE_TTL_MS = 15 * 60 * 1000;

const clinicianActor = (c: ClinicianPrincipal) => ({ kind: "clinician" as const, id: c.clinicianId });

/** Registers a patient and gives them a pseudonymous subject at this organization (ADR-0002 §6). */
export async function registerPatient(
  deps: NodeDeps,
  clinician: ClinicianPrincipal,
  input: { displayName: string; birthDate: string },
): Promise<Patient> {
  const subject = Subject.make(newId());
  return orgTransaction(deps, clinician.organizationId, async (tx) => {
    const at = nowIso(deps);
    await insertPatient(tx, { organizationId: clinician.organizationId, subject, ...input, createdAt: at });
    await appendAudit(deps.crypto, tx, clinician.organizationId, {
      type: "patient-registered",
      at,
      actor: clinicianActor(clinician),
      subject,
      details: {},
    });
    return (await getPatient(tx, clinician.organizationId, subject)) as Patient;
  });
}

/** A one-time link code, shown to the patient in person (ADR-0007 §2). */
export async function issueLinkCode(deps: NodeDeps, clinician: ClinicianPrincipal, subject: string) {
  const patient = await getPatient(deps.db, clinician.organizationId, subject);
  if (!patient) throw notFound("Patient");
  if (patient.linked) throw conflict("Patient is already linked");
  const code = randomLinkCode();
  // The code is the only identity proof (ADR-0007 §2), so who issued it is audited.
  return orgTransaction(deps, clinician.organizationId, async (tx) => {
    const now = deps.clock.now();
    const expiresAt = new Date(now.getTime() + LINK_CODE_TTL_MS).toISOString();
    await insertLinkCode(tx, {
      codeHash: hashSecret(code),
      organizationId: clinician.organizationId,
      subject: patient.subject,
      expiresAt,
    });
    await appendAudit(deps.crypto, tx, clinician.organizationId, {
      type: "link-code-issued",
      at: now.toISOString(),
      actor: clinicianActor(clinician),
      subject: patient.subject,
      details: { expiresAt },
    });
    return { code, expiresAt };
  });
}

/** The patient app links with a code and a fresh per-organization key (ADR-0002 §6, ADR-0003 §2). */
export async function linkDevice(deps: NodeDeps, input: { code: string; patientKey: string }) {
  // Small-order or non-canonical keys would let signatures verify without the secret.
  // A well-formed ML-DSA-87 key: 2592 bytes, as canonical base64url (ADR-0009 §2).
  if (!isValidPublicKey(input.patientKey)) throw invalid("Patient key is not a valid ML-DSA-87 public key");
  const patientKey = PublicKey.make(input.patientKey);
  const patientKeyId = deps.crypto.keyIdOf(patientKey);
  const codeHash = hashSecret(input.code.trim().toUpperCase());
  return deps.db.transaction(async (tx) => {
    const code = await lockLinkCode(tx, codeHash);
    // One error for unknown, used and expired codes: no oracle for guessing.
    if (!code || code.used_at || new Date(code.expires_at).getTime() <= deps.clock.now().getTime()) {
      throw new DomainError(404, "invalid_link_code", "This link code is invalid or has expired");
    }
    const organizationId = code.organization_id;
    const subject = code.subject;
    // Same lock order as every other organization write (see orgTransaction).
    await tx.query("SELECT 1 FROM audit_heads WHERE organization_id = $1 FOR UPDATE", [organizationId]);
    const at = nowIso(deps);
    if (await getLink(tx, organizationId, subject)) throw conflict("Patient is already linked");
    if (await patientKeyInUse(tx, patientKeyId)) throw conflict("Patient keys are never reused across links");
    const org = await getHostedOrganization(tx, organizationId);
    const linkStatement: Signed<LinkStatement> = sign(
      deps.crypto,
      { type: "link-statement", organizationId, subject, patientKey, issuedAt: at },
      org.seed,
    );
    const deviceToken = randomToken();
    await insertLink(tx, {
      organizationId,
      subject,
      patientKey,
      patientKeyId,
      linkStatement,
      deviceTokenHash: hashSecret(deviceToken),
      linkedAt: at,
    });
    await markLinkCodeUsed(tx, codeHash, at);
    await appendAudit(deps.crypto, tx, organizationId, {
      type: "patient-linked",
      at,
      actor: { kind: "patient", id: subject },
      subject,
      details: {},
    });
    return {
      organization: { id: org.id, name: org.name, publicKey: org.publicKey },
      nodeId: deps.nodeId,
      subject,
      linkStatement,
      deviceToken,
    };
  });
}
