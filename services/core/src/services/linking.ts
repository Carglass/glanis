import type { Forbidden, Invalid, LinkResult, NotFound, RelinkResult, RelinkTicket } from "@glanis/api-contract";
import { Conflict } from "@glanis/api-contract";
import {
  Crypto,
  type DeviceRevocation,
  isSignedBy,
  isValidPublicKey,
  type LinkStatement,
  newId,
  OrganizationId,
  type PatientKeyRotation,
  PublicKey,
  type Signed,
  Subject,
  signingInput,
  verifyPatientKeyRotation,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { conflict, invalid, invalidLinkCode, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { listGrants, listRequests } from "../repos/consent";
import {
  getHostedOrganization,
  getOrganizationPublic,
  listOrganizationKeyRotations,
  listOrganizationKeys,
} from "../repos/organizations";
import {
  addRecoveryDeviceToken,
  getLink,
  getPatient,
  insertLink,
  insertLinkCode,
  insertPatient,
  listPatientKeyHistory,
  lockLinkCode,
  lockPatientKey,
  lookupLinkCodeOrg,
  markLinkCodeUsed,
  type Patient,
  type PatientLink,
  patientKeyInUse,
  revokeDeviceToken,
  rotateLink,
} from "../repos/patients";
import { hashSecret, randomLinkCode, randomToken } from "../tokens";
import {
  type ClinicianPrincipal,
  NodeIdentity,
  nowIso,
  nowMillis,
  orgRead,
  orgReadSnapshot,
  orgTransaction,
} from "./context";
import { signAsOrganization } from "./org-keys";

const LINK_CODE_TTL_MS = 15 * 60 * 1000;
/** How far ahead of the node's clock a patient-signed `issuedAt` may be. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

const clinicianActor = (c: ClinicianPrincipal) => ({ kind: "clinician" as const, id: c.clinicianId });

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
      const sql = yield* SqlClient.SqlClient;
      const organizationId = p.organizationId;
      const subject = edit?.subject ?? Subject.make(newId());
      const previous = edit ? yield* getPatient(organizationId, subject) : undefined;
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
      const matches = yield* sql<{ sameMrn: boolean; mrn: string }>`
 SELECT lower(mrn)=lower(${mrn}) AS "sameMrn", mrn FROM patients
 WHERE organization_id=${organizationId} AND subject<>${subject} AND (
 lower(mrn)=lower(${mrn}) OR (lower(trim(regexp_replace(display_name, '[[:space:]]+', ' ', 'g')))=lower(${displayName}) AND birth_date=${birthDate}::date)
 OR (${email}<>'' AND lower(email)=lower(${email}))
 OR (${digits}<>'' AND regexp_replace(phone,'[^0-9]','','g')=${digits}))
 ORDER BY "sameMrn" DESC LIMIT 1`;
      const match = matches[0];
      if (match?.sameMrn) return yield* conflict("MRN already assigned in this clinic.");
      if (match && !edit && !input.confirmDistinct)
        return yield* new Conflict({
          code: "possible_duplicate",
          message: `Possible duplicate. Review MRN ${match.mrn} before creating a separate chart.`,
        });
      if (edit) {
        yield* sql`UPDATE patients SET display_name=${displayName},birth_date=${birthDate}::date,mrn=${mrn},phone=${phone},email=${email},revision=revision+1
 WHERE organization_id=${organizationId} AND subject=${subject}`;
      } else {
        yield* insertPatient({ organizationId, subject, displayName, birthDate, mrn, phone, email, createdAt: at });
      }
      yield* appendAudit(organizationId, {
        type: edit ? "patient-updated" : "patient-registered",
        at,
        actor: clinicianActor(p),
        subject,
        details: { duplicateAcknowledged: !!match && !edit },
      });
      return (yield* getPatient(organizationId, subject)) as Patient;
    }),
  );

/** A one-time link code, shown to the patient in person. */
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
      // The code is the only identity proof, so who issued it is audited.
      yield* insertLinkCode({
        codeHash: hashSecret(crypto, code),
        organizationId: clinician.organizationId,
        subject: patient.subject,
        expiresAt,
        purpose: "link",
        linkGeneration: null,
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

/** The patient app links with a code and a fresh per-organization key. */
export const linkDevice = (input: {
  readonly code: string;
  readonly patientKey: string;
}): Effect.Effect<
  LinkResult,
  Invalid | NotFound | Conflict | SqlError | OrgSignerError,
  SqlClient.SqlClient | Crypto | OrgSigner | NodeIdentity
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const { nodeId } = yield* NodeIdentity;
    // A well-formed ML-DSA-87 key: 2592 bytes, as canonical base64url.
    if (!isValidPublicKey(input.patientKey)) {
      return yield* invalid("Patient key is not a valid ML-DSA-87 public key");
    }
    const patientKey = PublicKey.make(input.patientKey);
    const patientKeyId = crypto.keyIdOf(patientKey);
    const codeHash = hashSecret(crypto, input.code.trim().toUpperCase());

    // Pre-organization lookup through narrow SECURITY DEFINER function.
    const codeRef = yield* lookupLinkCodeOrg(codeHash);
    if (!codeRef) return yield* invalidLinkCode();

    // Acquire audit head lock FIRST via orgTransaction (strict lock order).
    return yield* orgTransaction(
      codeRef.organizationId,
      Effect.gen(function* () {
        const code = yield* lockLinkCode(codeRef.organizationId, codeHash);
        const nowMs = yield* nowMillis;
        // One error for unknown, used, expired and re-link codes: no oracle for guessing.
        if (code?.purpose !== "link" || code.used_at || new Date(code.expires_at).getTime() <= nowMs) {
          return yield* invalidLinkCode();
        }
        const organizationId = code.organization_id;
        const subject = code.subject;
        const at = new Date(nowMs).toISOString();
        if (yield* getLink(organizationId, subject)) return yield* conflict("Patient is already linked");
        yield* lockPatientKey(patientKeyId);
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
          linkGeneration: 1,
          linkStatement,
          deviceToken,
        };
      }),
    );
  });

// ── Device loss: re-link, key rotation and remote kill ────

/**
 * A re-link code, issued after in-person proofing for a patient who is already linked.
 * Bound to the subject's current link generation, single-use, stored hashed, valid for 15 minutes.
 */
export const issueRelinkCode = (
  clinician: ClinicianPrincipal,
  subject: string,
): Effect.Effect<{ code: string; expiresAt: string }, NotFound | Conflict | SqlError, SqlClient.SqlClient | Crypto> =>
  orgTransaction(
    clinician.organizationId,
    Effect.gen(function* () {
      const crypto = yield* Crypto;
      const patient = yield* getPatient(clinician.organizationId, subject);
      if (!patient) return yield* notFound("Patient");
      const link = yield* getLink(clinician.organizationId, patient.subject, { lock: "share" });
      if (!link) return yield* conflict("Patient is not linked yet: issue a link code");
      const code = randomLinkCode(crypto);
      const nowMs = yield* nowMillis;
      const at = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + LINK_CODE_TTL_MS).toISOString();
      yield* insertLinkCode({
        codeHash: hashSecret(crypto, code),
        organizationId: clinician.organizationId,
        subject: patient.subject,
        expiresAt,
        purpose: "relink",
        linkGeneration: link.linkGeneration,
      });
      yield* appendAudit(clinician.organizationId, {
        type: "relink-code-issued",
        at,
        actor: clinicianActor(clinician),
        subject: patient.subject,
        details: { expiresAt, linkGeneration: link.linkGeneration },
      });
      return { code, expiresAt };
    }),
  );

/** A usable re-link code for the subject's current link, or the one error for every other case. */
const usableRelinkCode = (
  organizationId: string,
  codeHash: string,
  link: PatientLink | undefined,
  lock: boolean,
): Effect.Effect<import("../repos/patients").LinkCodeRow, NotFound | SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const code = yield* lockLinkCode(organizationId, codeHash, lock);
    const nowMs = yield* nowMillis;
    // One error for unknown, used, expired, stale and first-link codes: no oracle for guessing.
    if (
      code?.purpose !== "relink" ||
      code.used_at ||
      new Date(code.expires_at).getTime() <= nowMs ||
      !link ||
      link.subject !== code.subject ||
      code.link_generation !== link.linkGeneration
    ) {
      return yield* invalidLinkCode();
    }
    return code;
  });

/**
 * Tells the device what a re-link code is bound to, so it can sign its key rotation.
 * Does not consume the code: the rotation does, after checking these values again.
 */
export const redeemRelinkCode = (
  rawCode: string,
): Effect.Effect<RelinkTicket, NotFound | SqlError, SqlClient.SqlClient | Crypto | NodeIdentity> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const { nodeId } = yield* NodeIdentity;
    const codeHash = hashSecret(crypto, rawCode.trim().toUpperCase());
    const codeRef = yield* lookupLinkCodeOrg(codeHash);
    if (!codeRef) return yield* invalidLinkCode();
    return yield* orgRead(
      codeRef.organizationId,
      Effect.gen(function* () {
        const link = yield* getLink(codeRef.organizationId, codeRef.subject);
        const code = yield* usableRelinkCode(codeRef.organizationId, codeHash, link, false);
        const org = yield* getHostedOrganization(code.organization_id);
        const current = link as PatientLink;
        return {
          organization: { id: org.id, name: org.name, publicKey: org.publicKey },
          nodeId,
          subject: current.subject,
          linkGeneration: current.linkGeneration,
          oldKeyId: current.patientKeyId,
          expiresAt: new Date(code.expires_at).toISOString(),
        };
      }),
    );
  });

/**
 * Applies a patient key rotation in one transaction with its audit event. Holding the
 * audit head, then the subject's link row `FOR UPDATE`, it consumes the re-link code, checks that
 * `linkGeneration` and `oldKeyId` still name the current link, retires K_O (nothing it signs is
 * accepted from then on), revokes every device credential, signs a new link statement for K'_O at
 * the next generation, and issues a new device token.
 */
export const relinkDevice = (input: {
  readonly code: string;
  readonly rotation: Signed<PatientKeyRotation>;
}): Effect.Effect<
  RelinkResult,
  Invalid | NotFound | Conflict | SqlError | OrgSignerError,
  SqlClient.SqlClient | Crypto | OrgSigner | NodeIdentity
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const { nodeId } = yield* NodeIdentity;
    const r = input.rotation.body;
    if (!isValidPublicKey(r.newPublicKey)) return yield* invalid("The new key is not a valid ML-DSA-87 public key");
    // Proof of possession of K'_O, verified before any lock is taken.
    if (!verifyPatientKeyRotation(crypto, input.rotation)) {
      return yield* invalid("The key rotation is not signed by its new key");
    }
    const newKeyId = crypto.keyIdOf(r.newPublicKey);
    const codeHash = hashSecret(crypto, input.code.trim().toUpperCase());
    const codeRef = yield* lookupLinkCodeOrg(codeHash);
    if (!codeRef) return yield* invalidLinkCode();

    return yield* orgTransaction(
      codeRef.organizationId,
      Effect.gen(function* () {
        const link = yield* getLink(codeRef.organizationId, codeRef.subject, { lock: "update" });
        const rawCode = yield* lockLinkCode(codeRef.organizationId, codeHash, true);
        const nowMs = yield* nowMillis;

        const buildRelinkResult = (
          org: { readonly id: OrganizationId; readonly name: string; readonly publicKey: PublicKey },
          subject: Subject,
          linkGeneration: number,
          linkStatement: Signed<LinkStatement>,
          deviceToken: string,
        ) =>
          Effect.gen(function* () {
            const storedGrants = yield* listGrants(org.id, subject);
            const storedRequests = yield* listRequests(org.id, subject);
            const history = yield* listPatientKeyHistory(org.id, subject);
            const replacedByMap = new Map<string, (typeof storedGrants)[number]["grant"]["body"]["id"]>();
            for (const sg of storedGrants) {
              if (sg.grant.body.replaces) replacedByMap.set(sg.grant.body.replaces, sg.grant.body.id);
            }
            return {
              organization: { id: org.id, name: org.name, publicKey: org.publicKey },
              nodeId,
              subject,
              linkGeneration,
              linkStatement,
              deviceToken,
              grants: storedGrants.map((sg) => ({
                grant: sg.grant,
                appliedAt: sg.appliedAt,
                revocation: sg.revocation,
                revocationAppliedAt: sg.revocation ? sg.endedAt : null,
                replacedBy: replacedByMap.get(sg.grant.body.id) ?? null,
              })),
              requests: storedRequests.map((sr) => ({
                request: sr.request,
                status: sr.status,
                decidedAt: sr.decidedAt,
              })),
              patientKeyHistory: history.map((h) => h.linkStatement),
            };
          });

        // Recover a committed transfer when the response dropped before the device received its
        // token: requires the exact unexpired re-link code, proof of possession of the already-
        // installed key K'_O (verified above), and an unrevoked link at generation + 1. Never
        // applies the rotation a second time; callers without K'_O fall through to invalidLinkCode.
        if (
          rawCode?.purpose === "relink" &&
          rawCode.used_at !== null &&
          new Date(rawCode.expires_at).getTime() > nowMs &&
          link &&
          link.subject === rawCode.subject &&
          rawCode.link_generation !== null &&
          link.linkGeneration === rawCode.link_generation + 1 &&
          link.deviceRevokedAt === null &&
          r.organizationId === link.organizationId &&
          r.subject === link.subject &&
          r.linkGeneration === rawCode.link_generation &&
          newKeyId === link.patientKeyId
        ) {
          const history = yield* listPatientKeyHistory(link.organizationId, link.subject);
          const retired = history.find((h) => h.linkGeneration === rawCode.link_generation);
          if (retired && retired.patientKeyId === r.oldKeyId) {
            const org = yield* getHostedOrganization(link.organizationId);
            const deviceToken = randomToken(crypto);
            // Append the hashed recovery token in PostgreSQL without overwriting `device_token_hash`,
            // so delayed responses from earlier in-flight attempts stay valid across processes.
            yield* addRecoveryDeviceToken(
              link.organizationId,
              link.subject,
              link.linkGeneration,
              hashSecret(crypto, deviceToken),
            );
            return yield* buildRelinkResult(org, link.subject, link.linkGeneration, link.linkStatement, deviceToken);
          }
        }

        if (
          rawCode?.purpose !== "relink" ||
          rawCode.used_at ||
          new Date(rawCode.expires_at).getTime() <= nowMs ||
          !link ||
          link.subject !== rawCode.subject ||
          rawCode.link_generation !== link.linkGeneration
        ) {
          return yield* invalidLinkCode();
        }
        const current = link;
        const at = new Date(nowMs).toISOString();
        if (r.organizationId !== current.organizationId || r.subject !== current.subject) {
          return yield* invalid("The key rotation is for another link");
        }
        // Two recoveries cannot race: the second one names a generation or key that is gone.
        if (r.linkGeneration !== current.linkGeneration || r.oldKeyId !== current.patientKeyId) {
          return yield* conflict("The link changed since this re-link code was redeemed");
        }
        if (Date.parse(r.issuedAt) > nowMs + MAX_CLOCK_SKEW_MS) {
          return yield* invalid("The key rotation is dated in the future");
        }
        // Any other signature must be the optional historical one by the old key: evidence only.
        const extra = input.rotation.signatures.filter((s) => s.keyId !== newKeyId);
        if (extra.some((s) => s.keyId !== current.patientKeyId)) {
          return yield* invalid("The key rotation carries a signature by an unknown key");
        }
        const oldKeySigned = extra.length > 0 && isSignedBy(crypto, input.rotation, current.patientKey);
        if (extra.length > 0 && !oldKeySigned) return yield* invalid("The old key's signature does not verify");
        yield* lockPatientKey(newKeyId);
        if (yield* patientKeyInUse(newKeyId)) return yield* conflict("Patient keys are never reused across links");

        const org = yield* getHostedOrganization(current.organizationId);
        const newKey = PublicKey.make(r.newPublicKey);
        const linkStatement = yield* signAsOrganization<LinkStatement>(current.organizationId, {
          type: "link-statement",
          organizationId: current.organizationId,
          subject: current.subject,
          patientKey: newKey,
          issuedAt: at,
        });
        const deviceToken = randomToken(crypto);
        yield* rotateLink({
          current,
          linkedAt: at,
          retiredAt: at,
          rotationSignedBytes: signingInput(r),
          rotationSignatures: input.rotation.signatures,
          patientKey: newKey,
          patientKeyId: newKeyId,
          linkStatement,
          deviceTokenHash: hashSecret(crypto, deviceToken),
        });
        yield* markLinkCodeUsed(current.organizationId, codeHash, at);
        yield* appendAudit(current.organizationId, {
          type: "patient-key-rotated",
          at,
          actor: { kind: "patient", id: current.subject },
          subject: current.subject,
          details: {
            oldKeyId: current.patientKeyId,
            newKeyId,
            linkGeneration: current.linkGeneration + 1,
            oldKeySigned,
          },
        });
        return yield* buildRelinkResult(org, current.subject, current.linkGeneration + 1, linkStatement, deviceToken);
      }),
    );
  });

/** Revokes the device credential of a link, under the organization lock. Idempotent. */
const revokeLinkDevice = (
  organizationId: OrganizationId,
  subject: string,
  actor: { kind: "clinician" | "patient"; id: string },
  check: (link: PatientLink) => Effect.Effect<void, Invalid | Conflict>,
): Effect.Effect<
  { revokedAt: string; linkGeneration: number },
  NotFound | Invalid | Conflict | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  orgTransaction(
    organizationId,
    Effect.gen(function* () {
      const link = yield* getLink(organizationId, subject, { lock: "update" });
      if (!link) return yield* notFound("Linked patient");
      yield* check(link);
      if (link.deviceRevokedAt !== null)
        return { revokedAt: link.deviceRevokedAt, linkGeneration: link.linkGeneration };
      const at = yield* nowIso;
      yield* revokeDeviceToken(organizationId, subject, at);
      yield* appendAudit(organizationId, {
        type: "device-revoked",
        at,
        actor,
        subject: link.subject,
        details: { linkGeneration: link.linkGeneration },
      });
      return { revokedAt: at, linkGeneration: link.linkGeneration };
    }),
  );

/** Remote kill by a clinician, bound to the link generation selected in the chart. */
export const revokeDeviceForPatient = (
  clinician: ClinicianPrincipal,
  subject: string,
  expectedGeneration: number,
): Effect.Effect<
  { revokedAt: string; linkGeneration: number },
  NotFound | Invalid | Conflict | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  revokeLinkDevice(clinician.organizationId, subject, clinicianActor(clinician), (link) =>
    link.linkGeneration !== expectedGeneration
      ? Effect.fail(conflict("The patient's linked device changed since this chart was loaded"))
      : Effect.void,
  );

/**
 * Remote kill by the patient, signed with the link's current key, typically restored
 * from a backup on a new device. It only removes authority, and it names its link generation, so a
 * replayed one never reaches a later device.
 */
export const revokeDeviceBySignature = (
  revocation: Signed<DeviceRevocation>,
): Effect.Effect<
  { revokedAt: string; linkGeneration: number },
  NotFound | Invalid | Conflict | Forbidden | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const r = revocation.body;
    // One uniform error for unknown organization, missing link, and unverifiable signature so
    // unauthenticated callers cannot probe whether a patient is linked (CWE-203).
    const unverified = () => invalid("The device revocation is not signed by the link's current key");
    const org = yield* getOrganizationPublic(r.organizationId);
    if (!org?.hosted) return yield* unverified();
    // Verified against a snapshot before the lock; the lock re-checks the key.
    const snapshot = yield* orgRead(r.organizationId, getLink(r.organizationId, r.subject));
    if (!snapshot || !isSignedBy(crypto, revocation, snapshot.patientKey)) {
      return yield* unverified();
    }
    if (Date.parse(r.issuedAt) > (yield* nowMillis) + MAX_CLOCK_SKEW_MS) {
      return yield* invalid("The device revocation is dated in the future");
    }
    return yield* revokeLinkDevice(r.organizationId, r.subject, { kind: "patient", id: r.subject }, (link) =>
      link.patientKeyId !== snapshot.patientKeyId || link.linkGeneration !== r.linkGeneration
        ? Effect.fail(conflict("The device revocation is for an earlier link"))
        : Effect.void,
    );
  });

/** An organization's public keys and rotation statements from one consistent snapshot. */
export const organizationKeys = (
  organizationId: string,
): Effect.Effect<import("@glanis/api-contract").OrganizationKeys, NotFound | SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const org = yield* getOrganizationPublic(organizationId);
    if (!org?.hosted) return yield* notFound("Organization");
    const id = OrganizationId.make(organizationId);
    const { keys, rotations } = yield* orgReadSnapshot(
      id,
      Effect.gen(function* () {
        const allKeys = yield* listOrganizationKeys;
        const orgRotations = yield* listOrganizationKeyRotations(id);
        return {
          keys: allKeys.filter((k) => k.organizationId === id),
          rotations: orgRotations,
        };
      }),
    );
    return {
      organizationId: id,
      keys: keys.map((k) => ({
        keyId: k.keyId,
        publicKey: k.publicKey,
        status: k.status,
        validFrom: k.validFrom,
        retiredAt: k.retiredAt,
        revokedAt: k.revokedAt,
      })),
      rotations: rotations.map((x) => x.statement),
    };
  });
