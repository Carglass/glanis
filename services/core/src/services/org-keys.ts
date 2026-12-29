import type { Conflict, NotFound } from "@glanis/api-contract";
import {
  type AuditEvent,
  base64urlEncode,
  Crypto,
  type DeliveryBinding,
  type Digest,
  digest,
  findStoredAuditChainBreak,
  type KeyId,
  type LabelAssertion,
  type LinkStatement,
  OrganizationId,
  type OrgKeyRotation,
  type PatientKeyRotation,
  type PublicKey,
  parseSignedBytesBody,
  type RecordVersionHeader,
  type Signature,
  type Signed,
  type StatusAssertion,
  type StoredAuditRow,
  statusKey,
  type Typed,
  verifyOrgKeyRotation,
  verifySignedBytes,
  verifySignedBytesWithKeys,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type OrgKeyInfo, OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { conflict, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import {
  activeOrganizationKeyId,
  getOrganizationPublic,
  insertOrganizationKey,
  insertOrganizationKeyRotation,
  lockOrganizationActiveKey,
  lockOrganizationKey,
  retireOrganizationKey,
  revokeOrganizationKeyRow,
  updateOrganizationPublicKey,
  verifiableOrganizationKeys,
} from "../repos/organizations";
import { fromCanonicalBytes, rowsOf, toUint8Array } from "../repos/rows";
import { nowIso, orgReadSnapshot, orgTransaction } from "./context";

/**
 * Signs as an organization. Runs inside the organization's `orgTransaction`: under its lock,
 * custody first follows the active key the database has committed, so a rotation that failed, or whose
 * commit outcome was never acknowledged, never leaves the node signing with a key the database does not name.
 */
export const signAsOrganization = <T extends Typed>(
  organizationId: OrganizationId,
  body: T,
): Effect.Effect<Signed<T>, SqlError | OrgSignerError, SqlClient.SqlClient | OrgSigner> =>
  Effect.gen(function* () {
    const signer = yield* OrgSigner;
    yield* followCommittedKey(organizationId);
    return yield* signer.sign(organizationId, body);
  });

/**
 * Makes custody's active key the one the database has committed as active, and returns it. Fails with
 * `no-active-key` when the database names none: custody alone never decides which key signs.
 * Callers hold the organization lock.
 */
export const followCommittedKey = (
  organizationId: OrganizationId,
): Effect.Effect<OrgKeyInfo, SqlError | OrgSignerError, SqlClient.SqlClient | OrgSigner> =>
  Effect.gen(function* () {
    const signer = yield* OrgSigner;
    const committed = yield* activeOrganizationKeyId(organizationId);
    if (committed === undefined) {
      return yield* new OrgSignerError({
        reason: "no-active-key",
        message: `Organization ${organizationId} has no active signing key in the database`,
      });
    }
    const custody = (yield* signer.keys(organizationId)).find((k) => k.status === "active");
    if (custody?.keyId === committed) return custody;
    return yield* signer.activate(organizationId, committed, yield* nowIso);
  });

/**
 * Atomically rotates an organization's active signing key:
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
    // Start from the committed key, not from custody: after a rotation whose COMMIT rolled back,
    // custody may still hold the successor the database never named.
    const active = yield* orgTransaction(organizationId, followCommittedKey(organizationId)).pipe(
      Effect.catchTag("OrgSignerError", (e) =>
        Effect.fail(e.reason === "no-active-key" ? notFound("Active organization key") : e),
      ),
    );
    if (expectedActiveKeyId !== undefined && active.keyId !== expectedActiveKeyId) {
      return yield* conflict(`Active key is ${active.keyId}, expected ${expectedActiveKeyId}`);
    }
    const at = yield* nowIso;
    const staged = yield* signer.rotate(organizationId, active.keyId, at);
    let committed = false;

    // Sanity check dual-signed statement before committing to DB.
    if (!verifyOrgKeyRotation(crypto, staged.statement, active.publicKey)) {
      yield* Effect.ignore(staged.abort);
      return yield* Effect.die(new Error("OrgSigner produced an invalid dual-signed rotation statement"));
    }

    return yield* orgTransaction(
      organizationId,
      Effect.gen(function* () {
        const locked = yield* lockOrganizationActiveKey(organizationId);
        if (!locked) return yield* notFound("Active organization key");
        if (locked.keyId !== active.keyId) {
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
        yield* staged.commit;
        committed = true;
        return { statement: staged.statement, oldKeyId: locked.keyId, newKey: staged.newKey };
      }),
    ).pipe(
      // Before the custody switch the transaction cannot have committed, so the successor is discarded.
      // After it, a COMMIT error does not tell whether PostgreSQL committed: custody keeps both keys, and
      // the next signing under the organization lock (or the next start-up) follows the committed key.
      Effect.onError(() => (committed ? Effect.void : Effect.ignore(staged.abort))),
    );
  });

/**
 * Revokes an organization signing key (compromise):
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
    return yield* orgTransaction(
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
  });

/**
 * Creates a new active signing key for an organization whose active key was revoked. No rotation
 * statement introduces it, because a revoked key must not vouch for its successor: patients trust it
 * only through a re-link code that names it.
 */
export const replaceRevokedOrganizationKey = (
  organizationId: OrganizationId,
): Effect.Effect<
  OrgKeyInfo,
  Conflict | NotFound | SqlError | OrgSignerError,
  SqlClient.SqlClient | Crypto | OrgSigner
> =>
  Effect.gen(function* () {
    const signer = yield* OrgSigner;
    const org = yield* getOrganizationPublic(organizationId);
    if (!org?.hosted) return yield* notFound("Organization");
    const at = yield* nowIso;
    return yield* orgTransaction(
      organizationId,
      Effect.gen(function* () {
        const active = yield* activeOrganizationKeyId(organizationId);
        if (active !== undefined) return yield* conflict(`Key ${active} is active: rotate it instead`);
        // `createKey` returns the key custody holds as active, if any. One the database already knows is
        // retired or revoked and must not come back. One it does not know was left by a transaction that
        // failed to commit, and is safe to use: so a retry of this operation reuses the same key.
        for (const held of yield* signer.keys(organizationId)) {
          if (held.status === "active" && (yield* lockOrganizationKey(organizationId, held.keyId))) {
            yield* signer.revoke(organizationId, held.keyId, at);
          }
        }
        const newKey = yield* signer.createKey(organizationId, at);
        yield* insertOrganizationKey(newKey);
        yield* updateOrganizationPublicKey(organizationId, newKey.publicKey);
        yield* appendAudit(organizationId, {
          type: "org-key-replaced",
          at,
          actor: { kind: "system", id: "key-replacement" },
          subject: null,
          details: { newKeyId: newKey.keyId },
        });
        return newKey;
      }),
    );
  });

export interface StoredVerificationReport {
  readonly auditChainBreakIndex: number;
  readonly invalidRecordVersions: string[];
  readonly invalidLinkStatement: boolean;
  readonly invalidKeyHistory: number[];
  readonly invalidGrants: string[];
  readonly invalidRevocations: string[];
  readonly invalidReceivedVersions: string[];
  readonly invalidAttachments: number;
}

/** Runs `fn`, or returns `undefined` if the stored bytes it decodes are malformed. */
const decoded = <A>(fn: () => A): A | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

const headerOf = (bytes: Uint8Array) => parseSignedBytesBody<RecordVersionHeader>(bytes, "record-version");

/**
 * Stored keys and signatures as they are, valid or not: `verifyStoredIntegrity` reports the malformed ones, so
 * reading them must not fail.
 */
const StoredKey = Schema.String.pipe(Schema.brand("PublicKey"));
const StoredSignatures = Schema.Unknown;

const preimageRows = rowsOf({ p: Schema.Uint8Array, h: Schema.Uint8Array });

const versionRows = rowsOf({ id: Schema.String, h: Schema.Uint8Array, sigs: StoredSignatures, c: Schema.Uint8Array });

const linkRows = rowsOf({
  b: Schema.Uint8Array,
  sigs: StoredSignatures,
  key: StoredKey,
  keyId: Schema.String,
  gen: Schema.Int,
});

const historyRows = rowsOf({
  gen: Schema.Int,
  key: StoredKey,
  keyId: Schema.String,
  lb: Schema.Uint8Array,
  ls: StoredSignatures,
  rb: Schema.Uint8Array,
  rs: StoredSignatures,
});

const grantRows = rowsOf({
  id: Schema.String,
  g: Schema.Uint8Array,
  gs: StoredSignatures,
  r: Schema.NullOr(Schema.Uint8Array),
  rs: StoredSignatures,
  key: StoredKey,
  gen: Schema.Int,
});

const receivedRows = rowsOf({
  id: Schema.String,
  source: OrganizationId,
  h: Schema.Uint8Array,
  hs: StoredSignatures,
  c: Schema.Uint8Array,
  sl: Schema.Uint8Array,
  sls: StoredSignatures,
  b: Schema.Uint8Array,
  bs: StoredSignatures,
});

const noticeRows = rowsOf({ status_key: Schema.String, signed_bytes: Schema.Uint8Array, signatures: StoredSignatures });

const attachmentRows = rowsOf({ kind: Schema.String, b: Schema.Uint8Array, sigs: StoredSignatures, key: StoredKey });

/**
 * Verifies stored audit chain and signed objects for an organization (and optional patient)
 * strictly against the exact stored `BYTEA` columns (`preimage_bytes`, `hash_bytes`, `*_signed_bytes`,
 * `content_canonical_bytes`) — never re-serializing `jsonb`.
 *
 * Reads raw rows: a row whose bytes do not decode is reported as invalid instead of aborting the report.
 * Uses active and retired organization keys; rejects revoked organization keys.
 */
export const verifyStoredIntegrity = (
  organizationId: OrganizationId,
  subject?: string,
): Effect.Effect<StoredVerificationReport, SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    // Signatures come from jsonb columns: a malformed value marks its row invalid instead of aborting the report.
    const signedBy = (bytes: Uint8Array, signatures: unknown, keys: readonly PublicKey[]) =>
      decoded(() => verifySignedBytesWithKeys(crypto, bytes, signatures as readonly Signature[], keys)) !== undefined;
    const signedByKey = (bytes: Uint8Array, signatures: unknown, key: PublicKey) =>
      decoded(() => verifySignedBytes(crypto, bytes, signatures as readonly Signature[], key)) === true;
    const bytes = toUint8Array;

    return yield* orgReadSnapshot(
      organizationId,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orgKeys = yield* verifiableOrganizationKeys;
        const keysFor = (orgId: OrganizationId): readonly PublicKey[] => orgKeys.get(orgId) ?? [];
        // Each preimage is decoded on its own: the first one that does not decode breaks the chain there.
        const auditRows = preimageRows(
          yield* sql`
          SELECT preimage_bytes AS p, hash_bytes AS h FROM audit_events
           WHERE organization_id = ${organizationId} ORDER BY seq`,
        );
        const storedAudit: StoredAuditRow[] = [];
        for (const r of auditRows) {
          const preimageBytes = bytes(r.p);
          const hashBytes = bytes(r.h);
          const unhashed = decoded(() => fromCanonicalBytes<Omit<AuditEvent, "hash">>(preimageBytes));
          if (unhashed === undefined) break;
          storedAudit.push({
            event: { ...unhashed, hash: base64urlEncode(hashBytes) as Digest },
            preimageBytes,
            hashBytes,
          });
        }
        const decodedBreak = findStoredAuditChainBreak(crypto, storedAudit);
        const auditChainBreakIndex =
          decodedBreak !== -1 ? decodedBreak : storedAudit.length < auditRows.length ? storedAudit.length : -1;

        const invalidRecordVersions: string[] = [];
        let invalidLinkStatement = false;
        const invalidKeyHistory: number[] = [];
        const invalidGrants: string[] = [];
        const invalidRevocations: string[] = [];
        const invalidReceivedVersions: string[] = [];
        let invalidAttachments = 0;

        if (subject) {
          const versions = versionRows(
            yield* sql`
            SELECT version_id AS id, header_signed_bytes AS h, header_signatures AS sigs, content_canonical_bytes AS c
              FROM record_versions WHERE organization_id = ${organizationId} AND subject = ${subject}`,
          );
          for (const v of versions) {
            const header = decoded(() => headerOf(bytes(v.h)));
            const ok =
              header !== undefined &&
              signedBy(bytes(v.h), v.sigs, keysFor(organizationId)) &&
              digest(crypto, bytes(v.c)) === header.contentHash;
            if (!ok) invalidRecordVersions.push(v.id);
          }

          const [link] = linkRows(
            yield* sql`
            SELECT link_statement_signed_bytes AS b, link_statement_signatures AS sigs,
                   patient_key AS key, patient_key_id AS "keyId", link_generation AS gen
              FROM patient_links WHERE organization_id = ${organizationId} AND subject = ${subject}`,
          );
          const history = historyRows(
            yield* sql`
            SELECT link_generation AS gen, patient_key AS key, patient_key_id AS "keyId",
                   link_statement_signed_bytes AS lb, link_statement_signatures AS ls,
                   rotation_signed_bytes AS rb, rotation_signatures AS rs
              FROM patient_key_history
             WHERE organization_id = ${organizationId} AND subject = ${subject}
             ORDER BY link_generation`,
          );

          if (link) {
            const statement = decoded(() => parseSignedBytesBody<LinkStatement>(bytes(link.b), "link-statement"));
            const keyIdMatches = decoded(() => crypto.keyIdOf(link.key)) === link.keyId;
            invalidLinkStatement =
              statement === undefined ||
              statement.organizationId !== organizationId ||
              statement.subject !== subject ||
              statement.patientKey !== link.key ||
              !keyIdMatches ||
              !signedBy(bytes(link.b), link.sigs, keysFor(organizationId));
          }

          const invalidKeyHistorySet = new Set<number>();
          for (const [i, h] of history.entries()) {
            const gen = Number(h.gen);
            const statement = decoded(() => parseSignedBytesBody<LinkStatement>(bytes(h.lb), "link-statement"));
            const rotation = decoded(() =>
              parseSignedBytesBody<PatientKeyRotation>(bytes(h.rb), "patient-key-rotation"),
            );
            const keyIdMatches = decoded(() => crypto.keyIdOf(h.key)) === h.keyId;
            const newKeyId = rotation ? decoded(() => crypto.keyIdOf(rotation.newPublicKey)) : undefined;
            const nextRow = history[i + 1];
            const nextKey = nextRow
              ? Number(nextRow.gen) === gen + 1
                ? nextRow.key
                : undefined
              : link && Number(link.gen) === gen + 1
                ? link.key
                : undefined;
            const isSigShape = (s: unknown): s is Signature =>
              typeof s === "object" && s !== null && typeof (s as { keyId?: unknown }).keyId === "string";
            const sigsValid =
              rotation !== undefined &&
              newKeyId !== undefined &&
              Array.isArray(h.rs) &&
              h.rs.every(isSigShape) &&
              signedByKey(bytes(h.rb), h.rs, rotation.newPublicKey) &&
              h.rs.every((s) => s.keyId === newKeyId || s.keyId === h.keyId) &&
              (!h.rs.some((s) => s.keyId === h.keyId) || signedByKey(bytes(h.rb), h.rs, h.key));
            const ok =
              gen === i + 1 &&
              keyIdMatches &&
              statement !== undefined &&
              statement.organizationId === organizationId &&
              statement.subject === subject &&
              statement.patientKey === h.key &&
              signedBy(bytes(h.lb), h.ls, keysFor(organizationId)) &&
              rotation !== undefined &&
              rotation.organizationId === organizationId &&
              rotation.subject === subject &&
              rotation.linkGeneration === gen &&
              rotation.oldKeyId === h.keyId &&
              rotation.newPublicKey === nextKey &&
              sigsValid;
            if (!ok) invalidKeyHistorySet.add(gen);
          }
          if (link) {
            // Detect gaps from the sorted history rows with bounded work so a corrupt huge
            // link_generation cannot stall the verifier.
            const MAX_MISSING_REPORTED = 64;
            let expected = 1;
            let reportedMissing = 0;
            const recordGap = (from: number, toExclusive: number) => {
              for (let g = from; g < toExclusive && reportedMissing < MAX_MISSING_REPORTED; g++) {
                invalidKeyHistorySet.add(g);
                reportedMissing++;
              }
            };
            const targetGen = Number(link.gen);
            for (const h of history) {
              const g = Number(h.gen);
              if (g > expected) recordGap(expected, Math.min(g, targetGen));
              if (g >= expected) expected = g + 1;
              if (reportedMissing >= MAX_MISSING_REPORTED) break;
            }
            if (expected < targetGen) recordGap(expected, targetGen);
          }
          invalidKeyHistory.push(...[...invalidKeyHistorySet].sort((a, b) => a - b));

          const grants = grantRows(
            yield* sql`
            SELECT id, grant_signed_bytes AS g, grant_signatures AS gs, revocation_signed_bytes AS r,
                   revocation_signatures AS rs, accepted_signer_key AS key, accepted_link_generation AS gen
              FROM grants WHERE organization_id = ${organizationId} AND subject = ${subject}`,
          );
          for (const g of grants) {
            if (!signedByKey(bytes(g.g), g.gs, g.key)) invalidGrants.push(g.id);
            // Revocation bytes without valid signatures (missing, null or malformed) are an invalid revocation.
            // A revocation may be signed by the key that accepted the grant or any successor generation.
            if (g.r) {
              const grantGen = Number(g.gen);
              const signers: PublicKey[] = [
                g.key,
                ...history.filter((h) => Number(h.gen) >= grantGen).map((h) => h.key),
                ...(link && Number(link.gen) >= grantGen ? [link.key] : []),
              ];
              if (!signedBy(bytes(g.r), g.rs ?? [], signers)) invalidRevocations.push(g.id);
            }
          }

          const received = receivedRows(
            yield* sql`
            SELECT version_id AS id, source_org_id AS source, header_signed_bytes AS h, header_signatures AS hs,
                   content_canonical_bytes AS c, source_link_signed_bytes AS sl, source_link_signatures AS sls,
                   binding_signed_bytes AS b, binding_signatures AS bs
              FROM received_versions WHERE organization_id = ${organizationId} AND subject = ${subject}`,
          );
          for (const r of received) {
            const sourceKeys = keysFor(r.source);
            const header = decoded(() => headerOf(bytes(r.h)));
            const sourceLink = decoded(() => parseSignedBytesBody<LinkStatement>(bytes(r.sl), "link-statement"));
            const binding = decoded(() => parseSignedBytesBody<DeliveryBinding>(bytes(r.b), "delivery-binding"));
            const ok =
              header !== undefined &&
              sourceLink !== undefined &&
              binding !== undefined &&
              signedBy(bytes(r.h), r.hs, sourceKeys) &&
              digest(crypto, bytes(r.c)) === header.contentHash &&
              signedBy(bytes(r.sl), r.sls, sourceKeys) &&
              signedByKey(bytes(r.b), r.bs, sourceLink.patientKey) &&
              signedByKey(bytes(r.b), r.bs, binding.target.patientKey);
            if (!ok) invalidReceivedVersions.push(r.id);
          }

          const notices = noticeRows(
            yield* sql`
            SELECT status_key, signed_bytes, signatures FROM received_status_notices
            WHERE organization_id = ${organizationId} AND subject = ${subject}`,
          );
          for (const notice of notices) {
            const signed = bytes(notice.signed_bytes);
            const body = decoded(() => parseSignedBytesBody<StatusAssertion>(signed, "status"));
            if (
              !body ||
              statusKey(body) !== notice.status_key ||
              !signedBy(signed, notice.signatures, keysFor(body.organizationId))
            )
              invalidAttachments++;
          }

          const attachments = attachmentRows(
            yield* sql`
            SELECT kind, signed_bytes AS b, signatures AS sigs, accepted_signer_key AS key
              FROM received_attachments WHERE organization_id = ${organizationId} AND subject = ${subject}`,
          );
          for (const a of attachments) {
            const ok =
              a.kind === "label-assertion"
                ? (() => {
                    const body = decoded(() => parseSignedBytesBody<LabelAssertion>(bytes(a.b), "label-assertion"));
                    return body !== undefined && signedBy(bytes(a.b), a.sigs, keysFor(body.organizationId));
                  })()
                : signedByKey(bytes(a.b), a.sigs, a.key);
            if (!ok) invalidAttachments++;
          }
        }

        return {
          auditChainBreakIndex,
          invalidRecordVersions,
          invalidLinkStatement,
          invalidKeyHistory,
          invalidGrants,
          invalidRevocations,
          invalidReceivedVersions,
          invalidAttachments,
        };
      }),
    );
  });
