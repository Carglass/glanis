import {
  CategoryId,
  type DeliveryBundle,
  type Digest,
  disclosureKeys,
  type KeyId,
  type LabelAssertion,
  OrganizationId,
  type PatientRestriction,
  type PublicKey,
  parseSignedBytesBody,
  type RecordContent,
  RecordId,
  type RecordVersion,
  type RecordVersionHeader,
  type Signed,
  type StatusAssertion,
  Subject,
  signingInput,
  statusKey,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type Query, query } from "./query";
import {
  chunks,
  DbBigint,
  DbSignatures,
  DbTimestamp,
  fromCanonicalBytes,
  fromSignedBytes,
  iso,
  isoOrNull,
  json,
  rowsOf,
  toUint8Array,
} from "./rows";

/**
 * Lightweight projection of a received version for metadata views and consent evaluation:
 * reads only `header_signed_bytes` and scalar columns, skipping `content_canonical_bytes`,
 * `source_link_*`, `binding_*`, and all ML-DSA-87 signatures.
 */
export interface ReceivedHeader {
  readonly versionId: VersionId;
  readonly recordId: RecordId;
  readonly sourceOrgId: OrganizationId;
  readonly category: CategoryId;
  readonly headerBody: RecordVersionHeader;
  readonly state: "active" | "sealed";
  readonly firstAccessedAt: string | null;
  readonly receivedAt: string;
}

/** Version-only projection for opening a received record (skips sourceLink & binding signatures). */
export interface ReceivedRecordOpen {
  readonly recordId: RecordId;
  readonly subject: Subject;
  readonly sourceOrgId: OrganizationId;
  readonly category: CategoryId;
  readonly version: RecordVersion;
  readonly state: "active" | "sealed";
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

export interface VerifiedAttachmentBodies {
  readonly labelAssertions: Signed<LabelAssertion>[];
  readonly restrictions: Signed<PatientRestriction>[];
}

export interface BatchReceivedItem {
  readonly bundle: DeliveryBundle;
  readonly bytes: {
    readonly headerSignedBytes: Uint8Array;
    readonly contentCanonicalBytes: Uint8Array;
    readonly sourceLinkSignedBytes: Uint8Array;
    readonly bindingSignedBytes: Uint8Array;
  };
}

/** Inserts a batch of received versions in a single multi-row `INSERT`. */
export const insertReceivedBatch = (
  organizationId: string,
  subject: string,
  items: readonly BatchReceivedItem[],
  at: string,
  acceptedLinkGeneration: number,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (items.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    const values = items.map(({ bundle, bytes }) => {
      const h = bundle.version.header.body;
      return sql`(
        ${organizationId}, ${h.versionId}, ${h.recordId}, ${subject}, ${h.organizationId}, ${h.category},
        ${bytes.headerSignedBytes}, ${json(bundle.version.header.signatures)}::jsonb,
        ${bytes.contentCanonicalBytes},
        ${bytes.sourceLinkSignedBytes},
        ${json(bundle.sourceLink.signatures)}::jsonb,
        ${bytes.bindingSignedBytes},
        ${json(bundle.binding.signatures)}::jsonb,
        ${acceptedLinkGeneration}, 'active', ${at}::timestamptz
      )`;
    });
    for (const batch of chunks(values)) {
      yield* sql`
        INSERT INTO received_versions
          (organization_id, version_id, record_id, subject, source_org_id, category,
           header_signed_bytes, header_signatures, content_canonical_bytes,
           source_link_signed_bytes, source_link_signatures,
           binding_signed_bytes, binding_signatures,
           accepted_link_generation, state, received_at)
        VALUES ${sql.csv(batch)}
      `;
    }
  });

const ReceivedState = Schema.Literals(["active", "sealed"]);

const receivedForOpenRows = rowsOf({
  recordId: RecordId,
  subject: Subject,
  sourceOrgId: OrganizationId,
  category: CategoryId,
  state: ReceivedState,
  headerSignedBytes: Schema.Uint8Array,
  headerSignatures: DbSignatures,
  contentCanonicalBytes: Schema.Uint8Array,
});

/** One received version for clinical reading, locked `FOR UPDATE`. */
export const getReceivedForOpen = (
  organizationId: string,
  versionId: string,
): Effect.Effect<ReceivedRecordOpen | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = receivedForOpenRows(
      yield* sql`
      SELECT record_id AS "recordId", subject, source_org_id AS "sourceOrgId", category, state,
             header_signed_bytes AS "headerSignedBytes", header_signatures AS "headerSignatures",
             content_canonical_bytes AS "contentCanonicalBytes"
        FROM received_versions
       WHERE organization_id = ${organizationId} AND version_id = ${versionId}
       FOR UPDATE`,
    );
    if (!rows[0]) return;
    const { headerSignedBytes, headerSignatures, contentCanonicalBytes, ...rest } = rows[0];
    return {
      ...rest,
      version: {
        header: fromSignedBytes<RecordVersionHeader>(headerSignedBytes, headerSignatures, "record-version"),
        content: fromCanonicalBytes<RecordContent>(contentCanonicalBytes),
      },
    };
  });

const getReceivedStatesRows = rowsOf({ version_id: Schema.String, subject: Schema.String, state: Schema.String });

/** Batch lookup of received states for a delivery batch (avoids N+1 queries inside orgTransaction). */
export const getReceivedStates = (
  organizationId: string,
  versionIds: readonly string[],
): Effect.Effect<Map<string, { subject: string; state: string }>, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (versionIds.length === 0) return new Map();
    const sql = yield* SqlClient.SqlClient;
    const unique = [...new Set(versionIds)];
    const rows = getReceivedStatesRows(
      yield* sql`
      SELECT version_id, subject, state FROM received_versions
       WHERE organization_id = ${organizationId} AND version_id = ANY(${unique}::text[])`,
    );
    return new Map(rows.map((r) => [r.version_id, { subject: r.subject, state: r.state }]));
  });

const receivedHeaderRows = rowsOf({
  versionId: VersionId,
  recordId: RecordId,
  sourceOrgId: OrganizationId,
  category: CategoryId,
  headerSignedBytes: Schema.Uint8Array,
  state: ReceivedState,
  firstAccessedAt: Schema.NullOr(DbTimestamp),
  receivedAt: DbTimestamp,
});

export const listReceivedHeaders = (organizationId: string, subject: string): Query<ReceivedHeader[]> =>
  query(
    (sql) => sql`
      SELECT version_id AS "versionId", record_id AS "recordId", source_org_id AS "sourceOrgId", category,
             header_signed_bytes AS "headerSignedBytes",
             state, first_accessed_at AS "firstAccessedAt", received_at AS "receivedAt"
        FROM received_versions
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       ORDER BY received_at DESC
    `,
    (rows) =>
      receivedHeaderRows(rows).map(({ headerSignedBytes, firstAccessedAt, receivedAt, ...r }) => ({
        ...r,
        headerBody: parseSignedBytesBody<RecordVersionHeader>(toUint8Array(headerSignedBytes), "record-version"),
        firstAccessedAt: isoOrNull(firstAccessedAt),
        receivedAt: iso(receivedAt),
      })),
  );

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

export const setReceivedStateBatch = (
  organizationId: string,
  versionIds: readonly string[],
  state: "active" | "sealed",
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  versionIds.length === 0
    ? Effect.void
    : Effect.flatMap(SqlClient.SqlClient, (sql) =>
        Effect.asVoid(sql`
          UPDATE received_versions SET state = ${state}
           WHERE organization_id = ${organizationId} AND version_id = ANY(${[...versionIds]}::text[])
        `),
      );

export const deleteReceivedBatch = (
  organizationId: string,
  versionIds: readonly string[],
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  versionIds.length === 0
    ? Effect.void
    : Effect.flatMap(SqlClient.SqlClient, (sql) =>
        Effect.asVoid(sql`
          DELETE FROM received_versions
           WHERE organization_id = ${organizationId} AND version_id = ANY(${[...versionIds]}::text[])
        `),
      );

const statusKeyRows = rowsOf({ status_key: Schema.String });

export const receivedStatusKeys = (org: string, subject: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = statusKeyRows(
      yield* sql`SELECT status_key FROM received_status_notices
      WHERE organization_id = ${org} AND subject = ${subject}`,
    );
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

/** Batch insert of disclosure rows (chunked, deduplicated with `ON CONFLICT DO NOTHING`). */
export const insertDisclosuresBatch = (
  organizationId: string,
  pairs: readonly { readonly grantId: string; readonly header: RecordVersionHeader }[],
  at: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const values = pairs.map(
      (p) =>
        sql`(${organizationId}, ${p.grantId}, ${p.header.versionId}, ${at}::timestamptz, ${disclosureKeys(p.header)}::text[])`,
    );
    for (const batch of chunks(values)) {
      yield* sql`
        INSERT INTO disclosures (organization_id, grant_id, version_id, disclosed_at, status_keys)
        VALUES ${sql.csv(batch)}
        ON CONFLICT DO NOTHING
      `;
    }
  });

const disclosureStatsRows = rowsOf({ grant_id: Schema.String, n: DbBigint, last: Schema.NullOr(DbTimestamp) });

export const disclosureStats = (
  organizationId: string,
  subject: string,
): Query<Map<string, { count: number; last: string | null }>> =>
  query(
    (sql) => sql`
      SELECT d.grant_id, count(*)::int AS n, max(d.disclosed_at) AS last
        FROM disclosures d
        JOIN grants g ON g.organization_id = d.organization_id AND g.id = d.grant_id
       WHERE d.organization_id = ${organizationId} AND g.subject = ${subject}
       GROUP BY d.grant_id
    `,
    (rows) =>
      new Map(disclosureStatsRows(rows).map((r) => [r.grant_id, { count: Number(r.n), last: isoOrNull(r.last) }])),
  );

/**
 * Stores pre-verified attachments in a single multi-row `INSERT ... ON CONFLICT DO NOTHING`
 * (zero hashing or signature verification inside the transaction); returns how many were newly inserted.
 */
export const insertVerifiedAttachments = (
  organizationId: string,
  subject: string,
  attachments: readonly PrecomputedAttachment[],
  at: string,
): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (attachments.length === 0) return 0;
    const sql = yield* SqlClient.SqlClient;
    const values = attachments.map(
      (row) => sql`(
        ${organizationId}, ${subject}, ${row.recordId}, ${row.kind}, ${row.bodyHash},
        ${row.signedBytes}, ${json(row.object.signatures)}::jsonb,
        ${row.signerKey}, ${row.signerKeyId}, ${row.linkGeneration}, ${at}::timestamptz
      )`,
    );
    let added = 0;
    for (const batch of chunks(values)) {
      const inserted = yield* sql`
        INSERT INTO received_attachments
          (organization_id, subject, record_id, kind, body_hash,
           signed_bytes, signatures, accepted_signer_key, accepted_signer_key_id, accepted_link_generation, received_at)
        VALUES ${sql.csv(batch)}
        ON CONFLICT DO NOTHING
        RETURNING 1
      `;
      added += inserted.length;
    }
    return added;
  });

const attachmentBodyRows = rowsOf({
  kind: Schema.Literals(["label-assertion", "patient-restriction"]),
  signed_bytes: Schema.Uint8Array,
});

/**
 * Lightweight attachment read for crypto-free consent evaluation: reads ONLY `kind` and `signed_bytes`
 * (skipping ~10 KB of ML-DSA-87 signatures and signer public keys per attachment).
 */
export const listAttachmentBodies = (
  organizationId: string,
  subject: string,
): Effect.Effect<VerifiedAttachmentBodies, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = attachmentBodyRows(
      yield* sql`
      SELECT kind, signed_bytes
        FROM received_attachments
       WHERE organization_id = ${organizationId} AND subject = ${subject}
    `,
    );
    const labelAssertions: Signed<LabelAssertion>[] = [];
    const restrictions: Signed<PatientRestriction>[] = [];
    for (const r of rows) {
      if (r.kind === "label-assertion") {
        labelAssertions.push({
          body: parseSignedBytesBody<LabelAssertion>(toUint8Array(r.signed_bytes), "label-assertion"),
          signatures: [],
        });
      } else {
        restrictions.push({
          body: parseSignedBytesBody<PatientRestriction>(toUint8Array(r.signed_bytes), "patient-restriction"),
          signatures: [],
        });
      }
    }
    return { labelAssertions, restrictions };
  });
