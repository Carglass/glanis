import {
  type CategoryId,
  canonicalBytes,
  type DeliveryBinding,
  type DeliveryBundle,
  type Digest,
  disclosureKeys,
  type KeyId,
  type LabelAssertion,
  type LinkStatement,
  type OrganizationId,
  type PatientRestriction,
  type PublicKey,
  type RecordContent,
  type RecordId,
  type RecordVersionHeader,
  type Signed,
  type StatusAssertion,
  type Subject,
  signingInput,
  statusKey,
  type VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { fromCanonicalBytes, fromSignedBytes, iso, isoOrNull, json, toUint8Array } from "./rows";

export interface ReceivedVersion {
  readonly organizationId: OrganizationId;
  readonly versionId: VersionId;
  readonly recordId: RecordId;
  readonly subject: Subject;
  readonly sourceOrgId: OrganizationId;
  readonly category: CategoryId;
  readonly bundle: DeliveryBundle;
  readonly headerSignedBytes: Uint8Array;
  readonly headerSignatures: DeliveryBundle["version"]["header"]["signatures"];
  readonly contentCanonicalBytes: Uint8Array;
  readonly sourceLinkSignedBytes: Uint8Array;
  readonly sourceLinkSignatures: DeliveryBundle["sourceLink"]["signatures"];
  readonly bindingSignedBytes: Uint8Array;
  readonly bindingSignatures: DeliveryBundle["binding"]["signatures"];
  readonly acceptedLinkGeneration: number;
  readonly state: "active" | "sealed";
  readonly firstAccessedAt: string | null;
  readonly receivedAt: string;
}

export interface PrecomputedAttachment {
  readonly kind: "label-assertion" | "patient-restriction";
  readonly recordId: RecordId;
  readonly object: Signed<LabelAssertion> | Signed<PatientRestriction>;
  readonly bodyHash: Digest;
  readonly signedBytes: Uint8Array;
  readonly signerKey: PublicKey;
  readonly signerKeyId: KeyId;
  readonly linkGeneration: number;
}

export interface StoredAttachment<T extends LabelAssertion | PatientRestriction> {
  readonly object: Signed<T>;
  readonly signedBytes: Uint8Array;
  readonly signatures: Signed<T>["signatures"];
  readonly acceptedSignerKey: PublicKey;
  readonly acceptedSignerKeyId: KeyId;
  readonly acceptedLinkGeneration: number;
}

interface ReceivedRow {
  organizationId: OrganizationId;
  versionId: VersionId;
  recordId: RecordId;
  subject: Subject;
  sourceOrgId: OrganizationId;
  category: CategoryId;
  headerSignedBytes: Uint8Array;
  headerSignatures: DeliveryBundle["version"]["header"]["signatures"];
  contentCanonicalBytes: Uint8Array;
  sourceLinkSignedBytes: Uint8Array;
  sourceLinkSignatures: DeliveryBundle["sourceLink"]["signatures"];
  bindingSignedBytes: Uint8Array;
  bindingSignatures: DeliveryBundle["binding"]["signatures"];
  acceptedLinkGeneration: number;
  state: "active" | "sealed";
  firstAccessedAt: Date | string | null;
  receivedAt: Date | string;
}

/**
 * Rebuilds a held delivery bundle from its stored signed and canonical bytes, never from the `bundle`
 * jsonb projection. Its labels and restrictions are the accepted attachments about the
 * same record, each rebuilt from its own stored bytes.
 */
const toReceived = (
  r: ReceivedRow,
  attachments: {
    readonly labelAssertions: readonly Signed<LabelAssertion>[];
    readonly restrictions: readonly Signed<PatientRestriction>[];
  },
): ReceivedVersion => {
  const header = fromSignedBytes<RecordVersionHeader>(r.headerSignedBytes, r.headerSignatures, "record-version");
  const h = header.body;
  const bundle: DeliveryBundle = {
    version: { header, content: fromCanonicalBytes<RecordContent>(r.contentCanonicalBytes) },
    sourceLink: fromSignedBytes<LinkStatement>(r.sourceLinkSignedBytes, r.sourceLinkSignatures, "link-statement"),
    binding: fromSignedBytes<DeliveryBinding>(r.bindingSignedBytes, r.bindingSignatures, "delivery-binding"),
    labelAssertions: attachments.labelAssertions.filter(
      (a) =>
        a.body.organizationId === h.organizationId &&
        a.body.recordId === h.recordId &&
        a.body.versionId === h.versionId,
    ),
    restrictions: attachments.restrictions.filter((x) => x.body.recordId === h.recordId),
  };
  return toReceivedVersion(r, bundle);
};

const toReceivedVersion = (r: ReceivedRow, bundle: DeliveryBundle): ReceivedVersion => ({
  organizationId: r.organizationId,
  versionId: r.versionId,
  recordId: r.recordId,
  subject: r.subject,
  sourceOrgId: r.sourceOrgId,
  category: r.category,
  bundle,
  headerSignedBytes: toUint8Array(r.headerSignedBytes),
  headerSignatures: r.headerSignatures,
  contentCanonicalBytes: toUint8Array(r.contentCanonicalBytes),
  sourceLinkSignedBytes: toUint8Array(r.sourceLinkSignedBytes),
  sourceLinkSignatures: r.sourceLinkSignatures,
  bindingSignedBytes: toUint8Array(r.bindingSignedBytes),
  bindingSignatures: r.bindingSignatures,
  acceptedLinkGeneration: Number(r.acceptedLinkGeneration),
  state: r.state,
  firstAccessedAt: isoOrNull(r.firstAccessedAt),
  receivedAt: iso(r.receivedAt),
});

export interface InsertReceivedBytes {
  readonly headerSignedBytes?: Uint8Array;
  readonly contentCanonicalBytes?: Uint8Array;
  readonly sourceLinkSignedBytes?: Uint8Array;
  readonly bindingSignedBytes?: Uint8Array;
}

export const insertReceived = (
  organizationId: string,
  subject: string,
  bundle: DeliveryBundle,
  at: string,
  acceptedLinkGeneration: number,
  precomputed?: InsertReceivedBytes,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const h = bundle.version.header.body;
    const headerSignedBytes = precomputed?.headerSignedBytes ?? signingInput(h);
    const contentCanonicalBytes = precomputed?.contentCanonicalBytes ?? canonicalBytes(bundle.version.content);
    const sourceLinkSignedBytes = precomputed?.sourceLinkSignedBytes ?? signingInput(bundle.sourceLink.body);
    const bindingSignedBytes = precomputed?.bindingSignedBytes ?? signingInput(bundle.binding.body);
    yield* sql`
      INSERT INTO received_versions
        (organization_id, version_id, record_id, subject, source_org_id, category, bundle,
         header_signed_bytes, header_signatures, content_canonical_bytes,
         source_link_signed_bytes, source_link_signatures,
         binding_signed_bytes, binding_signatures,
         accepted_link_generation, state, received_at)
      VALUES
        (${organizationId}, ${h.versionId}, ${h.recordId}, ${subject}, ${h.organizationId}, ${h.category},
         ${json(bundle)}::jsonb,
         ${headerSignedBytes}, ${json(bundle.version.header.signatures)}::jsonb, ${contentCanonicalBytes},
         ${sourceLinkSignedBytes}, ${json(bundle.sourceLink.signatures)}::jsonb,
         ${bindingSignedBytes}, ${json(bundle.binding.signatures)}::jsonb,
         ${acceptedLinkGeneration}, 'active', ${at}::timestamptz)
    `;
  });

const RECEIVED_COLS = `organization_id AS "organizationId", version_id AS "versionId", record_id AS "recordId", subject,
  source_org_id AS "sourceOrgId", category,
  header_signed_bytes AS "headerSignedBytes", header_signatures AS "headerSignatures",
  content_canonical_bytes AS "contentCanonicalBytes",
  source_link_signed_bytes AS "sourceLinkSignedBytes", source_link_signatures AS "sourceLinkSignatures",
  binding_signed_bytes AS "bindingSignedBytes", binding_signatures AS "bindingSignatures",
  accepted_link_generation AS "acceptedLinkGeneration",
  state, first_accessed_at AS "firstAccessedAt", received_at AS "receivedAt"`;

export const getReceived = (
  organizationId: string,
  versionId: string,
  opts: { readonly lock?: boolean } = {},
): Effect.Effect<ReceivedVersion | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<ReceivedRow>(
      `SELECT ${RECEIVED_COLS} FROM received_versions
        WHERE organization_id = $1 AND version_id = $2${opts.lock ? " FOR UPDATE" : ""}`,
      [organizationId, versionId],
    );
    const row = rows[0];
    if (!row) return;
    return toReceived(row, yield* listAttachments(organizationId, row.subject));
  });

/** Who holds a received version and in which state, without rebuilding its bundle (delivery deduplication). */
export const getReceivedState = (
  organizationId: string,
  versionId: string,
): Effect.Effect<{ subject: string; state: string } | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ subject: string; state: string }>`
      SELECT subject, state FROM received_versions
       WHERE organization_id = ${organizationId} AND version_id = ${versionId}`;
    return rows[0];
  });

/** Batch lookup of received states for a delivery batch (avoids N+1 queries inside orgTransaction). */
export const getReceivedStates = (
  organizationId: string,
  versionIds: readonly string[],
): Effect.Effect<Map<string, { subject: string; state: string }>, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (versionIds.length === 0) return new Map();
    const sql = yield* SqlClient.SqlClient;
    const unique = [...new Set(versionIds)];
    const rows = yield* sql<{ version_id: string; subject: string; state: string }>`
      SELECT version_id, subject, state FROM received_versions
       WHERE organization_id = ${organizationId} AND version_id = ANY(${unique}::text[])`;
    return new Map(rows.map((r) => [r.version_id, { subject: r.subject, state: r.state }]));
  });

export const listReceived = (
  organizationId: string,
  subject: string,
): Effect.Effect<ReceivedVersion[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<ReceivedRow>(
      `SELECT ${RECEIVED_COLS} FROM received_versions
        WHERE organization_id = $1 AND subject = $2
        ORDER BY received_at DESC`,
      [organizationId, subject],
    );
    if (rows.length === 0) return [];
    const attachments = yield* listAttachments(organizationId, subject);
    return rows.map((r) => toReceived(r, attachments));
  });

export const markAccessed = (
  organizationId: string,
  versionId: string,
  at: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE received_versions SET first_accessed_at = ${at}::timestamptz
       WHERE organization_id = ${organizationId} AND version_id = ${versionId} AND first_accessed_at IS NULL
    `),
  );

export const setReceivedState = (
  organizationId: string,
  versionId: string,
  state: "active" | "sealed",
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE received_versions SET state = ${state}
       WHERE organization_id = ${organizationId} AND version_id = ${versionId}
    `),
  );

export const deleteReceived = (
  organizationId: string,
  versionId: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      DELETE FROM received_versions WHERE organization_id = ${organizationId} AND version_id = ${versionId}
    `),
  );

export const insertDisclosure = (
  organizationId: string,
  grantId: string,
  header: RecordVersionHeader,
  at: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO disclosures (organization_id, grant_id, version_id, disclosed_at, status_keys)
      VALUES (${organizationId}, ${grantId}, ${header.versionId}, ${at}::timestamptz, ${disclosureKeys(header)}::text[])
      ON CONFLICT DO NOTHING
    `),
  );

export const receivedStatusKeys = (org: string, subject: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ status_key: string }>`SELECT status_key FROM received_status_notices
      WHERE organization_id = ${org} AND subject = ${subject}`;
    return new Set(rows.map((r) => r.status_key));
  });

export const storeReceivedStatus = (org: string, subject: string, assertion: Signed<StatusAssertion>, at: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const key = statusKey(assertion.body);
    const disclosed = yield* sql`SELECT 1 FROM disclosures d JOIN grants g
      ON d.organization_id = g.organization_id AND d.grant_id = g.id
      WHERE d.organization_id = ${org} AND g.subject = ${subject} AND ${key} = ANY(d.status_keys) LIMIT 1`;
    if (!disclosed.length) return "unknown" as const;
    const rows = yield* sql`INSERT INTO received_status_notices
      (organization_id, subject, status_key, signed_bytes, signatures, received_at)
      VALUES (${org}, ${subject}, ${key}, ${signingInput(assertion.body)}, ${json(assertion.signatures)}::jsonb, ${at}::timestamptz)
      ON CONFLICT DO NOTHING RETURNING status_key`;
    return rows.length ? ("stored" as const) : ("duplicate" as const);
  });

export const disclosureStats = (
  organizationId: string,
  subject: string,
): Effect.Effect<Map<string, { count: number; last: string | null }>, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ grant_id: string; n: number | bigint; last: Date | string | null }>`
      SELECT d.grant_id, count(*)::int AS n, max(d.disclosed_at) AS last
        FROM disclosures d
        JOIN grants g ON g.organization_id = d.organization_id AND g.id = d.grant_id
       WHERE d.organization_id = ${organizationId} AND g.subject = ${subject}
       GROUP BY d.grant_id
    `;
    return new Map(rows.map((r) => [r.grant_id, { count: Number(r.n), last: isoOrNull(r.last) }]));
  });

/**
 * Stores pre-verified attachments (zero hashing or signature verification inside the transaction);
 * returns how many were newly inserted.
 */
export const insertVerifiedAttachments = (
  organizationId: string,
  subject: string,
  attachments: readonly PrecomputedAttachment[],
  at: string,
): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    let added = 0;
    for (const row of attachments) {
      const inserted = yield* sql`
        INSERT INTO received_attachments
          (organization_id, subject, record_id, kind, object, body_hash,
           signed_bytes, signatures, accepted_signer_key, accepted_signer_key_id, accepted_link_generation, received_at)
        VALUES
          (${organizationId}, ${subject}, ${row.recordId}, ${row.kind}, ${json(row.object)}::jsonb, ${row.bodyHash},
           ${row.signedBytes}, ${json(row.object.signatures)}::jsonb,
           ${row.signerKey}, ${row.signerKeyId}, ${row.linkGeneration}, ${at}::timestamptz)
        ON CONFLICT DO NOTHING
        RETURNING 1
      `;
      added += inserted.length;
    }
    return added;
  });

export const listAttachments = (
  organizationId: string,
  subject: string,
): Effect.Effect<
  {
    readonly labelAssertions: Signed<LabelAssertion>[];
    readonly restrictions: Signed<PatientRestriction>[];
    readonly storedLabelAssertions: StoredAttachment<LabelAssertion>[];
    readonly storedRestrictions: StoredAttachment<PatientRestriction>[];
  },
  SqlError,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      kind: string;
      signed_bytes: Uint8Array;
      signatures: unknown;
      accepted_signer_key: PublicKey;
      accepted_signer_key_id: KeyId;
      accepted_link_generation: number;
    }>`
      SELECT kind, signed_bytes, signatures,
             accepted_signer_key, accepted_signer_key_id, accepted_link_generation
        FROM received_attachments
       WHERE organization_id = ${organizationId} AND subject = ${subject}
    `;
    const storedLabelAssertions: StoredAttachment<LabelAssertion>[] = [];
    const storedRestrictions: StoredAttachment<PatientRestriction>[] = [];
    for (const r of rows) {
      if (r.kind === "label-assertion") {
        storedLabelAssertions.push({
          object: fromSignedBytes<LabelAssertion>(
            r.signed_bytes,
            r.signatures as Signed<LabelAssertion>["signatures"],
            "label-assertion",
          ),
          signedBytes: toUint8Array(r.signed_bytes),
          signatures: r.signatures as Signed<LabelAssertion>["signatures"],
          acceptedSignerKey: r.accepted_signer_key,
          acceptedSignerKeyId: r.accepted_signer_key_id,
          acceptedLinkGeneration: Number(r.accepted_link_generation),
        });
      } else if (r.kind === "patient-restriction") {
        storedRestrictions.push({
          object: fromSignedBytes<PatientRestriction>(
            r.signed_bytes,
            r.signatures as Signed<PatientRestriction>["signatures"],
            "patient-restriction",
          ),
          signedBytes: toUint8Array(r.signed_bytes),
          signatures: r.signatures as Signed<PatientRestriction>["signatures"],
          acceptedSignerKey: r.accepted_signer_key,
          acceptedSignerKeyId: r.accepted_signer_key_id,
          acceptedLinkGeneration: Number(r.accepted_link_generation),
        });
      }
    }
    return {
      labelAssertions: storedLabelAssertions.map((a) => a.object),
      restrictions: storedRestrictions.map((r) => r.object),
      storedLabelAssertions,
      storedRestrictions,
    };
  });
