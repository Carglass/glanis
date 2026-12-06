import type { Conflict, NotFound } from "@glanis/api-contract";
import {
  Crypto,
  digest,
  findStoredAuditChainBreak,
  type KeyId,
  type OrganizationId,
  type OrgKeyRotation,
  type PublicKey,
  type Signed,
  verifyOrgKeyRotation,
  verifySignedBytes,
  verifySignedBytesWithKeys,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type OrgKeyInfo, OrgSigner, type OrgSignerError } from "../crypto/org-signer";
import { conflict, notFound } from "../errors";
import { appendAudit, listStoredAuditRows } from "../repos/audit";
import { listGrants } from "../repos/consent";
import {
  insertOrganizationKey,
  insertOrganizationKeyRotation,
  lockOrganizationActiveKey,
  lockOrganizationKey,
  retireOrganizationKey,
  revokeOrganizationKeyRow,
  updateOrganizationPublicKey,
  verifiableOrganizationKeys,
} from "../repos/organizations";
import { getLink } from "../repos/patients";
import { listAttachments, listReceived } from "../repos/received";
import { listStoredVersions } from "../repos/records";
import { nowIso, orgRead, orgTransaction } from "./context";

/**
 * Atomically rotates an organization's active signing key (ADR-0010 §1):
 * 1. Stages a successor key in `OrgSigner` and dual-signs the `org-key-rotation` statement.
 * 2. Inside `orgTransaction`, locks the active key row `FOR UPDATE`, verifies it still matches
 *    `expectedActiveKeyId`, retires the old key, activates the successor, updates `organizations.public_key`,
 *    persists the rotation statement with exact signed bytes, and appends an `org-key-rotated` audit event.
 * 3. Commits (or aborts on failure) the staged key in `OrgSigner`.
 */
export const rotateOrganizationKey = (
  organizationId: OrganizationId,
  expectedActiveKeyId?: KeyId,
): Effect.Effect<
  { readonly statement: Signed<OrgKeyRotation>; readonly oldKeyId: KeyId; readonly newKey: OrgKeyInfo },
  Conflict | NotFound | SqlError | OrgSignerError,
  SqlClient.SqlClient | Crypto | OrgSigner
> =>
  Effect.gen(function* () {
    const signer = yield* OrgSigner;
    const crypto = yield* Crypto;
    const currentKeys = yield* signer.keys(organizationId);
    const active = currentKeys.find((k) => k.status === "active");
    if (!active) return yield* notFound("Active organization key");
    const targetOldKeyId = expectedActiveKeyId ?? active.keyId;
    if (active.keyId !== targetOldKeyId) {
      return yield* conflict(`Active key is ${active.keyId}, expected ${targetOldKeyId}`);
    }
    const at = yield* nowIso;
    const staged = yield* signer.rotate(organizationId, targetOldKeyId, at);
    let committed = false;

    // Sanity check dual-signed statement before committing to DB.
    if (!verifyOrgKeyRotation(crypto, staged.statement, active.publicKey)) {
      yield* staged.abort().pipe(Effect.catch(() => Effect.void));
      return yield* Effect.die(new Error("OrgSigner produced an invalid dual-signed rotation statement"));
    }

    const result = yield* orgTransaction(
      organizationId,
      Effect.gen(function* () {
        const locked = yield* lockOrganizationActiveKey(organizationId);
        if (!locked) return yield* notFound("Active organization key");
        if (locked.keyId !== targetOldKeyId) {
          return yield* conflict(`Active key changed concurrently to ${locked.keyId}`);
        }
        yield* retireOrganizationKey(organizationId, locked.keyId, at);
        yield* insertOrganizationKey(staged.newKey);
        yield* updateOrganizationPublicKey(organizationId, staged.newKey.publicKey);
        yield* insertOrganizationKeyRotation(organizationId, locked.keyId, staged.statement, at);
        yield* appendAudit(organizationId, {
          type: "org-key-rotated",
          at,
          actor: { kind: "system", id: "key-rotation" },
          subject: null,
          details: { oldKeyId: locked.keyId, newKeyId: staged.newKey.keyId },
        });
        // Custody switches while the organization lock is held. Every organization signature is made
        // under that lock, so none is made with a key the committed database state does not name.
        yield* staged.commit();
        committed = true;
        return { statement: staged.statement, oldKeyId: locked.keyId, newKey: staged.newKey };
      }),
    ).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          // The database kept the old key: custody returns to it, and the successor is discarded.
          if (committed) yield* signer.activate(organizationId, targetOldKeyId, at);
          yield* staged.abort();
        }).pipe(Effect.catch(() => Effect.void)),
      ),
    );
    return result;
  });

/**
 * Revokes an organization signing key (compromise, ADR-0010 §1):
 * records `revoked_at`, transitions status to `'revoked'`, disables signing in `OrgSigner`,
 * and appends an `org-key-revoked` audit event. From this moment on, signatures from this key
 * are rejected during verification.
 */
export const revokeOrganizationKey = (
  organizationId: OrganizationId,
  keyId: KeyId,
): Effect.Effect<
  { readonly keyId: KeyId; readonly revokedAt: string },
  NotFound | SqlError | OrgSignerError,
  SqlClient.SqlClient | Crypto | OrgSigner
> =>
  Effect.gen(function* () {
    const signer = yield* OrgSigner;
    const at = yield* nowIso;
    const revoked = yield* orgTransaction(
      organizationId,
      Effect.gen(function* () {
        const row = yield* lockOrganizationKey(organizationId, keyId);
        if (!row) return yield* notFound("Organization key");
        if (row.status === "revoked") return { keyId, revokedAt: row.revokedAt ?? at };
        yield* revokeOrganizationKeyRow(organizationId, keyId, at);
        yield* appendAudit(organizationId, {
          type: "org-key-revoked",
          at,
          actor: { kind: "system", id: "key-revocation" },
          subject: null,
          details: { keyId, previousStatus: row.status },
        });
        // Custody revokes under the organization lock, before the commit: if the commit then fails,
        // custody stays revoked and the node fails closed rather than signing with the key.
        yield* signer
          .revoke(organizationId, keyId, at)
          .pipe(
            Effect.catchTag("OrgSignerError", (e) => (e.reason === "key-not-found" ? Effect.void : Effect.fail(e))),
          );
        return { keyId, revokedAt: at };
      }),
    );
    return revoked;
  });

export interface StoredVerificationReport {
  readonly auditChainBreakIndex: number;
  readonly invalidRecordVersions: string[];
  readonly invalidLinkStatement: boolean;
  readonly invalidGrants: string[];
  readonly invalidRevocations: string[];
  readonly invalidReceivedVersions: string[];
  readonly invalidAttachments: number;
}

/**
 * Verifies stored audit chain and signed objects for an organization (and optional patient)
 * strictly against the exact stored `BYTEA` columns (`preimage_bytes`, `hash_bytes`, `*_signed_bytes`,
 * `content_canonical_bytes`) — never re-serializing `jsonb` (ADR-0009 §8, ADR-0010 §1).
 *
 * Uses active and retired organization keys; rejects revoked organization keys.
 */
export const verifyStoredIntegrity = (
  organizationId: OrganizationId,
  subject?: string,
): Effect.Effect<StoredVerificationReport, SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const orgKeys = yield* verifiableOrganizationKeys;
    const keysFor = (orgId: OrganizationId): readonly PublicKey[] => orgKeys.get(orgId) ?? [];

    return yield* orgRead(
      organizationId,
      Effect.gen(function* () {
        const auditRows = yield* listStoredAuditRows(organizationId);
        const auditChainBreakIndex = findStoredAuditChainBreak(crypto, auditRows);

        const invalidRecordVersions: string[] = [];
        let invalidLinkStatement = false;
        const invalidGrants: string[] = [];
        const invalidRevocations: string[] = [];
        const invalidReceivedVersions: string[] = [];
        let invalidAttachments = 0;

        if (subject) {
          const versions = yield* listStoredVersions(organizationId, subject);
          for (const v of versions) {
            const sigOk =
              verifySignedBytesWithKeys(crypto, v.headerSignedBytes, v.headerSignatures, keysFor(organizationId)) !==
              undefined;
            const hashOk = digest(crypto, v.contentCanonicalBytes) === v.version.header.body.contentHash;
            if (!sigOk || !hashOk) invalidRecordVersions.push(v.version.header.body.versionId);
          }

          const link = yield* getLink(organizationId, subject);
          if (link) {
            const ok =
              verifySignedBytesWithKeys(
                crypto,
                link.linkStatementSignedBytes,
                link.linkStatementSignatures,
                keysFor(organizationId),
              ) !== undefined;
            if (!ok) invalidLinkStatement = true;
          }

          const grants = yield* listGrants(organizationId, subject);
          for (const g of grants) {
            if (!verifySignedBytes(crypto, g.grantSignedBytes, g.grantSignatures, g.acceptedSignerKey)) {
              invalidGrants.push(g.grant.body.id);
            }
            if (g.revocationSignedBytes && g.revocationSignatures) {
              const revSigner = link?.patientKey ?? g.acceptedSignerKey;
              if (
                !verifySignedBytes(crypto, g.revocationSignedBytes, g.revocationSignatures, g.acceptedSignerKey) &&
                !verifySignedBytes(crypto, g.revocationSignedBytes, g.revocationSignatures, revSigner)
              ) {
                invalidRevocations.push(g.grant.body.id);
              }
            }
          }

          const received = yield* listReceived(organizationId, subject);
          for (const r of received) {
            const sourceKeys = keysFor(r.sourceOrgId);
            const headerOk =
              verifySignedBytesWithKeys(crypto, r.headerSignedBytes, r.headerSignatures, sourceKeys) !== undefined;
            const contentOk = digest(crypto, r.contentCanonicalBytes) === r.bundle.version.header.body.contentHash;
            const srcLinkOk =
              verifySignedBytesWithKeys(crypto, r.sourceLinkSignedBytes, r.sourceLinkSignatures, sourceKeys) !==
              undefined;
            const bindSrcOk = verifySignedBytes(
              crypto,
              r.bindingSignedBytes,
              r.bindingSignatures,
              r.bundle.sourceLink.body.patientKey,
            );
            const bindTgtOk = verifySignedBytes(
              crypto,
              r.bindingSignedBytes,
              r.bindingSignatures,
              r.bundle.binding.body.target.patientKey,
            );
            if (!headerOk || !contentOk || !srcLinkOk || !bindSrcOk || !bindTgtOk) {
              invalidReceivedVersions.push(r.versionId);
            }
          }

          const att = yield* listAttachments(organizationId, subject);
          for (const a of att.storedLabelAssertions) {
            if (
              verifySignedBytesWithKeys(crypto, a.signedBytes, a.signatures, keysFor(a.object.body.organizationId)) ===
              undefined
            ) {
              invalidAttachments++;
            }
          }
          for (const r of att.storedRestrictions) {
            if (!verifySignedBytes(crypto, r.signedBytes, r.signatures, r.acceptedSignerKey)) {
              invalidAttachments++;
            }
          }
        }

        return {
          auditChainBreakIndex,
          invalidRecordVersions,
          invalidLinkStatement,
          invalidGrants,
          invalidRevocations,
          invalidReceivedVersions,
          invalidAttachments,
        };
      }),
    );
  });
