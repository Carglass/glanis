import type { Conflict, NotFound, Unauthorized } from "@glanis/api-contract";
import {
  Crypto,
  type CryptoShape,
  canonicalBytes,
  type DeliveryBundle,
  type Digest,
  digest,
  evaluateVerifiedGrant,
  hashCanonical,
  type KeyId,
  type LabelAssertion,
  type OrganizationId,
  type PatientRestriction,
  type PublicKey,
  type RecordVersion,
  type Signed,
  signingInput,
  type VerifiedBundle,
  verifySignedBytes,
  verifySignedBytesWithKeys,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { conflict, notFound, unauthorized } from "../errors";
import { appendAudit } from "../repos/audit";
import { getGrant } from "../repos/consent";
import { listOrganizationKeys, lockOrganizationKeysForShare } from "../repos/organizations";
import { getLink, isValidDeviceTokenHash, type PatientLink } from "../repos/patients";
import {
  getReceivedState,
  insertDisclosure,
  insertReceived,
  insertVerifiedAttachments,
  listReceived,
  type PrecomputedAttachment,
} from "../repos/received";
import { expireDue } from "./consent";
import { CurrentDeviceTokenHash, type DevicePrincipal, nowIso, orgRead, orgTransaction } from "./context";
import { nodeVerifiedEvaluationContext } from "./evaluation-context";
import { reconcileHoldings } from "./retention";

/** One organization key whose signature on a copy of the assertion verified in Phase 1. */
interface LabelSigner {
  readonly keyId: KeyId;
  readonly publicKey: PublicKey;
  /** The copy that key signed, stored with it if Phase 2 picks this signer. */
  readonly assertion: Signed<LabelAssertion>;
}

/**
 * A label assertion, deduplicated by body, with every key that verifiably signed it: if one of
 * them is revoked before Phase 2, another still-valid signer keeps the label (it is never dropped
 * while valid evidence for it was received).
 */
interface Phase1LabelAssertion {
  readonly signedBytes: Uint8Array;
  readonly bodyHash: Digest;
  readonly signers: LabelSigner[];
}

const firstValidSigner = (a: Phase1LabelAssertion, isValid: (keyId: KeyId) => boolean): LabelSigner | undefined =>
  a.signers.find((s) => isValid(s.keyId));

interface Phase1Restriction {
  readonly restriction: Signed<PatientRestriction>;
  readonly signedBytes: Uint8Array;
  readonly bodyHash: Digest;
  readonly patientKeyId: KeyId;
  readonly patientKey: PublicKey;
  readonly linkGeneration: number;
}

interface Phase1Bundle {
  readonly raw: DeliveryBundle;
  readonly headerSignedBytes: Uint8Array;
  readonly contentCanonicalBytes: Uint8Array;
  readonly sourceLinkSignedBytes: Uint8Array;
  readonly bindingSignedBytes: Uint8Array;
  readonly headerKeyId: KeyId | undefined;
  readonly contentHashValid: boolean;
  readonly sourceLinkKeyId: KeyId | undefined;
  readonly sourceChainMetadataAndKaValid: boolean;
  readonly targetBindingKbValid: boolean;
  readonly labelAssertions: readonly Phase1LabelAssertion[];
  readonly restrictions: readonly Phase1Restriction[];
}

interface Phase1Result {
  readonly linkSnapshot: PatientLink;
  readonly bundles: readonly Phase1Bundle[];
  readonly reliedOrgKeyIds: readonly KeyId[];
  readonly allVerifiedLabelAssertions: readonly Phase1LabelAssertion[];
  readonly allVerifiedRestrictions: readonly Phase1Restriction[];
}

function verifyDeliveryPhase1(
  crypto: CryptoShape,
  device: DevicePrincipal,
  bundles: readonly DeliveryBundle[],
  linkSnapshot: PatientLink,
  nonRevokedOrgKeys: ReadonlyMap<OrganizationId, readonly PublicKey[]>,
): Phase1Result {
  const reliedOrgKeyIds = new Set<KeyId>();
  const keysFor = (orgId: OrganizationId): readonly PublicKey[] => nonRevokedOrgKeys.get(orgId) ?? [];

  // Deduplicate and verify all label assertions & patient restrictions across the batch once.
  const verifiedLabelsByHash = new Map<Digest, Phase1LabelAssertion>();
  const verifiedRestrictionsByHash = new Map<Digest, Phase1Restriction>();

  for (const b of bundles) {
    for (const a of b.labelAssertions) {
      let bodyHash: Digest;
      let signedBytes: Uint8Array;
      try {
        bodyHash = hashCanonical(crypto, a.body);
        signedBytes = signingInput(a.body);
      } catch {
        continue;
      }
      const entry = verifiedLabelsByHash.get(bodyHash) ?? { signedBytes, bodyHash, signers: [] };
      for (const publicKey of keysFor(a.body.organizationId)) {
        const keyId = crypto.keyIdOf(publicKey);
        if (entry.signers.some((s) => s.keyId === keyId)) continue;
        if (!verifySignedBytes(crypto, signedBytes, a.signatures, publicKey)) continue;
        entry.signers.push({ keyId, publicKey, assertion: a });
        reliedOrgKeyIds.add(keyId);
      }
      if (entry.signers.length > 0) verifiedLabelsByHash.set(bodyHash, entry);
    }

    for (const r of b.restrictions) {
      if (r.body.organizationId !== device.organizationId || r.body.patientRef !== device.subject) continue;
      let bodyHash: Digest;
      let signedBytes: Uint8Array;
      try {
        bodyHash = hashCanonical(crypto, r.body);
        if (verifiedRestrictionsByHash.has(bodyHash)) continue;
        signedBytes = signingInput(r.body);
      } catch {
        continue;
      }
      if (!verifySignedBytes(crypto, signedBytes, r.signatures, linkSnapshot.patientKey)) continue;
      verifiedRestrictionsByHash.set(bodyHash, {
        restriction: r,
        signedBytes,
        bodyHash,
        patientKeyId: linkSnapshot.patientKeyId,
        patientKey: linkSnapshot.patientKey,
        linkGeneration: linkSnapshot.linkGeneration,
      });
    }
  }

  const allVerifiedLabelAssertions = [...verifiedLabelsByHash.values()];
  const allVerifiedRestrictions = [...verifiedRestrictionsByHash.values()];

  const phase1Bundles: Phase1Bundle[] = bundles.map((bundle) => {
    const h = bundle.version.header.body;
    const headerSignedBytes = signingInput(h);
    const contentCanonicalBytes = canonicalBytes(bundle.version.content);
    const sourceLinkSignedBytes = signingInput(bundle.sourceLink.body);
    const bindingSignedBytes = signingInput(bundle.binding.body);

    const sourceKeys = keysFor(h.organizationId);
    const headerKeyId = verifySignedBytesWithKeys(
      crypto,
      headerSignedBytes,
      bundle.version.header.signatures,
      sourceKeys,
    );
    if (headerKeyId) reliedOrgKeyIds.add(headerKeyId);
    const contentHashValid = digest(crypto, contentCanonicalBytes) === h.contentHash;

    // Source organization's link is treated strictly as cryptographic evidence, NEVER a locked DB row (ADR-0009 §9).
    const sourceLinkBodyMatches =
      bundle.sourceLink.body.organizationId === h.organizationId && bundle.sourceLink.body.subject === h.subject;
    const sourceLinkKeyId = sourceLinkBodyMatches
      ? verifySignedBytesWithKeys(crypto, sourceLinkSignedBytes, bundle.sourceLink.signatures, sourceKeys)
      : undefined;
    if (sourceLinkKeyId) reliedOrgKeyIds.add(sourceLinkKeyId);

    const src = bundle.binding.body.source;
    const tgt = bundle.binding.body.target;
    const partiesMatch =
      src.organizationId === h.organizationId &&
      src.subject === h.subject &&
      src.patientKey === bundle.sourceLink.body.patientKey &&
      tgt.organizationId === device.organizationId &&
      tgt.subject === device.subject &&
      tgt.patientKey === linkSnapshot.patientKey;

    // K_A (source patient signature) is verified ONLY here in Phase 1 against sourceLink.body.patientKey.
    const kaValid =
      partiesMatch &&
      verifySignedBytes(crypto, bindingSignedBytes, bundle.binding.signatures, bundle.sourceLink.body.patientKey);
    // K_B (recipient patient signature) is verified here against linkSnapshot.patientKey; Phase 2 re-checks
    // that linkSnapshot.patientKeyId is still the subject's current key for the locked link generation.
    const kbValid =
      partiesMatch && verifySignedBytes(crypto, bindingSignedBytes, bundle.binding.signatures, linkSnapshot.patientKey);

    // Re-attach every verified assertion in the batch that applies to this record/version.
    const matchingLabels = allVerifiedLabelAssertions.filter((a) => {
      const body = (a.signers[0] as LabelSigner).assertion.body;
      return body.organizationId === h.organizationId && body.recordId === h.recordId && body.versionId === h.versionId;
    });
    const matchingRestrictions = allVerifiedRestrictions.filter((r) => r.restriction.body.recordId === h.recordId);

    return {
      raw: bundle,
      headerSignedBytes,
      contentCanonicalBytes,
      sourceLinkSignedBytes,
      bindingSignedBytes,
      headerKeyId,
      contentHashValid,
      sourceLinkKeyId,
      sourceChainMetadataAndKaValid: sourceLinkKeyId !== undefined && kaValid,
      targetBindingKbValid: kbValid,
      labelAssertions: matchingLabels,
      restrictions: matchingRestrictions,
    };
  });

  return {
    linkSnapshot,
    bundles: phase1Bundles,
    reliedOrgKeyIds: [...reliedOrgKeyIds],
    allVerifiedLabelAssertions,
    allVerifiedRestrictions,
  };
}

/**
 * Two-phase delivery ingest (ADR-0003 §6, ADR-0009 §9):
 *
 * - **Phase 1 (no transaction, no org lock):** reads a snapshot of the public key directory and this
 *   organization's patient link, builds exact canonical bytes, and verifies EVERY ML-DSA-87 signature
 *   and content hash across the batch.
 * - **Phase 2 (inside `orgTransaction`, ZERO signature verification and ZERO content hashing):**
 *   acquires locks in fixed order (`audit_heads FOR UPDATE` -> `patient_links FOR SHARE` ->
 *   `organization_keys FOR SHARE` -> `grants FOR UPDATE`), re-checks device credential, current
 *   patient key, and non-revoked status of every relied-on org key (retired stays valid, revoked fails),
 *   evaluates `evaluateVerifiedGrant`, and commits holdings + attachments + disclosures + audit atomically.
 */
export const ingestDelivery = (
  device: DevicePrincipal,
  grantId: string,
  bundles: readonly DeliveryBundle[],
): Effect.Effect<
  { accepted: string[]; rejected: { versionId: string; reasons: string[] }[] },
  NotFound | Conflict | Unauthorized | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const currentTokenHash = yield* CurrentDeviceTokenHash;

    // ── Phase 1: Read-only snapshot + ALL signature verification OUTSIDE orgTransaction ──
    const allOrgKeys = yield* listOrganizationKeys;
    const nonRevokedOrgKeys = new Map<OrganizationId, PublicKey[]>();
    for (const k of allOrgKeys) {
      if (k.status === "revoked") continue;
      const list = nonRevokedOrgKeys.get(k.organizationId) ?? [];
      list.push(k.publicKey);
      nonRevokedOrgKeys.set(k.organizationId, list);
    }

    const linkSnapshot = yield* orgRead(device.organizationId, getLink(device.organizationId, device.subject));
    if (!linkSnapshot || linkSnapshot.deviceRevokedAt !== null) {
      return yield* unauthorized("Device credential has been revoked");
    }
    if (currentTokenHash !== undefined && !isValidDeviceTokenHash(linkSnapshot, currentTokenHash)) {
      return yield* unauthorized("Device credential is no longer valid");
    }

    const phase1 = verifyDeliveryPhase1(crypto, device, bundles, linkSnapshot, nonRevokedOrgKeys);

    // ── Phase 2: Commit inside orgTransaction with fixed lock order and ZERO cryptography ──
    return yield* orgTransaction(
      device.organizationId,
      Effect.gen(function* () {
        // Lock order #1: audit_heads FOR UPDATE (acquired by orgTransaction).
        // Lock order #2: Authorization row — this organization's patient_links row FOR SHARE.
        const lockedLink = yield* getLink(device.organizationId, device.subject, { lock: "share" });
        if (!lockedLink || lockedLink.deviceRevokedAt !== null) {
          return yield* unauthorized("Device credential has been revoked");
        }
        if (currentTokenHash !== undefined && !isValidDeviceTokenHash(lockedLink, currentTokenHash)) {
          return yield* unauthorized("Device credential is no longer valid");
        }
        const patientKeyCurrent =
          lockedLink.patientKeyId === phase1.linkSnapshot.patientKeyId &&
          lockedLink.linkGeneration === phase1.linkSnapshot.linkGeneration;

        // Lock order #3: Relied-on key-directory rows FOR SHARE in deterministic key_id order.
        const keyStatuses = yield* lockOrganizationKeysForShare(phase1.reliedOrgKeyIds);
        // Retired keys stay valid for verification; only revoked (or missing) keys are rejected (ADR-0009 §9, ADR-0010 §1).
        const isOrgKeyValid = (keyId: KeyId | undefined): boolean => {
          if (!keyId) return false;
          const status = keyStatuses.get(keyId);
          return status === "active" || status === "retired";
        };

        // Clock read under the organization lock, and overdue expiries processed first (ADR-0003 §7).
        const at = yield* nowIso;
        yield* expireDue(device.organizationId, device.subject, at);

        // Lock order #4: Target grant row FOR UPDATE.
        const stored = yield* getGrant(device.organizationId, grantId, { lock: true });
        if (!stored || stored.grant.body.patientRef !== device.subject) return yield* notFound("Grant");
        if (stored.status !== "active") return yield* conflict(`Grant is ${stored.status}`);

        // Filter Phase 1 verified attachments by Phase 2 locked key statuses (zero crypto).
        const survivingAttachments: PrecomputedAttachment[] = [];
        for (const a of phase1.allVerifiedLabelAssertions) {
          const signer = firstValidSigner(a, isOrgKeyValid);
          if (!signer) continue;
          survivingAttachments.push({
            kind: "label-assertion",
            recordId: signer.assertion.body.recordId,
            object: signer.assertion,
            bodyHash: a.bodyHash,
            signedBytes: a.signedBytes,
            signerKey: signer.publicKey,
            signerKeyId: signer.keyId,
            linkGeneration: lockedLink.linkGeneration,
          });
        }
        if (patientKeyCurrent) {
          for (const r of phase1.allVerifiedRestrictions) {
            survivingAttachments.push({
              kind: "patient-restriction",
              recordId: r.restriction.body.recordId,
              object: r.restriction,
              bodyHash: r.bodyHash,
              signedBytes: r.signedBytes,
              signerKey: r.patientKey,
              signerKeyId: r.patientKeyId,
              linkGeneration: r.linkGeneration,
            });
          }
        }

        // Verified labels and restrictions are stored first, whatever happens to the records they are
        // about: they only ever narrow access, and must outlive any copy (ADR-0003 §6).
        let reconcile =
          (yield* insertVerifiedAttachments(device.organizationId, device.subject, survivingAttachments, at)) > 0;

        // Pre-verified versions in this batch that survived Phase 2 org-key checks count for supersession.
        const verifiedBatchVersions: RecordVersion[] = [];
        for (const pb of phase1.bundles) {
          if (pb.contentHashValid && isOrgKeyValid(pb.headerKeyId)) {
            verifiedBatchVersions.push(pb.raw.version);
          }
        }

        const held = yield* listReceived(device.organizationId, device.subject);
        const { ctx } = yield* nodeVerifiedEvaluationContext(
          device.organizationId,
          device.subject,
          at,
          held.map((h) => h.bundle),
          verifiedBatchVersions,
        );

        const accepted: string[] = [];
        const rejected: { versionId: string; reasons: string[] }[] = [];

        for (const pb of phase1.bundles) {
          const versionId = pb.raw.version.header.body.versionId;
          const existing = yield* getReceivedState(device.organizationId, versionId);
          if (existing && existing.subject !== device.subject) {
            rejected.push({ versionId, reasons: ["version-held-for-another-patient"] });
            continue;
          }
          if (existing?.state === "sealed") reconcile = true;

          const validLabels = pb.labelAssertions.flatMap((a) => {
            const signer = firstValidSigner(a, isOrgKeyValid);
            return signer ? [signer.assertion] : [];
          });
          const validRestrictions = patientKeyCurrent ? pb.restrictions.map((r) => r.restriction) : [];

          const verifiedBundle: VerifiedBundle = {
            version: pb.raw.version,
            recordVerified: pb.contentHashValid && isOrgKeyValid(pb.headerKeyId),
            sourceChainVerified:
              pb.sourceChainMetadataAndKaValid &&
              isOrgKeyValid(pb.sourceLinkKeyId) &&
              pb.targetBindingKbValid &&
              patientKeyCurrent,
            labelAssertions: validLabels,
            restrictions: validRestrictions,
          };

          const evaluation = evaluateVerifiedGrant(stored.grant, verifiedBundle, ctx, "delivery");
          if (!evaluation.covered) {
            rejected.push({ versionId, reasons: evaluation.reasons });
            continue;
          }
          if (!existing) {
            const cleanBundle: DeliveryBundle = {
              version: pb.raw.version,
              sourceLink: pb.raw.sourceLink,
              binding: pb.raw.binding,
              labelAssertions: validLabels,
              restrictions: validRestrictions,
            };
            yield* insertReceived(device.organizationId, device.subject, cleanBundle, at, lockedLink.linkGeneration, {
              headerSignedBytes: pb.headerSignedBytes,
              contentCanonicalBytes: pb.contentCanonicalBytes,
              sourceLinkSignedBytes: pb.sourceLinkSignedBytes,
              bindingSignedBytes: pb.bindingSignedBytes,
            });
            // Disclosed under every active grant that covers it, not only the one delivering it.
            reconcile = true;
          }
          yield* insertDisclosure(device.organizationId, grantId, versionId, at);
          accepted.push(versionId);
        }

        const actor = { kind: "patient" as const, id: device.subject };
        if (accepted.length) {
          yield* appendAudit(device.organizationId, {
            type: "records-delivered",
            at,
            actor,
            subject: device.subject,
            details: { grantId, versionIds: accepted },
          });
        }
        if (rejected.length) {
          yield* appendAudit(device.organizationId, {
            type: "delivery-rejected",
            at,
            actor,
            subject: device.subject,
            details: { grantId, rejected },
          });
        }
        if (reconcile) {
          yield* reconcileHoldings(device.organizationId, device.subject, at, actor, {
            grantId,
            reason: "delivery",
          });
        }
        return { accepted, rejected };
      }),
    );
  });
