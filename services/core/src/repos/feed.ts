import type { FeedEntry } from "@glanis/api-contract";
import {
  type AccessRequest,
  type AuditEvent,
  base64urlEncode,
  type Digest,
  type RecordContent,
  type RecordVersionHeader,
  type Signature,
  type StatusAssertion,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  chunks,
  DbBigint,
  DbSignatures,
  DbTimestamp,
  fromCanonicalBytes,
  fromSignedBytes,
  isoOrNull,
  json,
  rowsOf,
  toUint8Array,
} from "./rows";

const FeedKind = Schema.Literals([
  "record-version",
  "access-request",
  "consent-ack",
  "audit-event",
  "status-assertion",
] satisfies FeedEntry["kind"][]);
export type FeedKind = FeedEntry["kind"];

export interface FeedCanonicalMeta {
  readonly payload?: unknown;
  readonly signedBytes?: Uint8Array;
  readonly signatures?: readonly Signature[];
  readonly versionId?: string;
  readonly auditSeq?: number;
}

export interface FeedAppendInput extends FeedCanonicalMeta {
  readonly kind: FeedKind;
  readonly at: string;
}

export const initFeedHead = (
  organizationId: string,
  subject: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      sql`INSERT INTO feed_heads (organization_id, subject, seq) VALUES (${organizationId}, ${subject}, 0)`,
    ),
  );

export interface FeedPollState {
  readonly deviceTokenHash: string;
  readonly recoveryTokenHashes: readonly string[];
  readonly deviceRevokedAt: string | null;
  readonly feedSeq: number;
  /** The caller's checkpoint is in this organization's audit log, and its signing key is still the active one. */
  readonly checkpointCurrent: boolean;
  /** An unreleased version is due by `at`. */
  readonly resultDue: boolean;
}

const getFeedPollStateRows = rowsOf({
  deviceTokenHash: Schema.String,
  recoveryTokenHashes: Schema.Array(Schema.String),
  deviceRevokedAt: Schema.NullOr(DbTimestamp),
  feedSeq: Schema.NullOr(DbBigint),
  checkpointCurrent: Schema.Boolean,
  resultDue: Schema.Boolean,
});

/**
 * Single-query fast-path check for conditional `GET /v1/feed` (`If-None-Match`):
 * checks device revocation/credential validity, current patient feed head, and the caller's checkpoint
 * in one round-trip without transferring `patient_key` or `link_statement` bytes.
 */
export const getFeedPollState = (
  organizationId: string,
  subject: string,
  at: string,
  checkpoint: { readonly seq: number; readonly head: string; readonly keyId: string },
): Effect.Effect<FeedPollState | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = getFeedPollStateRows(
      yield* sql`
      SELECT l.device_token_hash AS "deviceTokenHash",
             l.recovery_token_hashes AS "recoveryTokenHashes",
             l.device_revoked_at AS "deviceRevokedAt",
             fh.seq AS "feedSeq",
             EXISTS (
               SELECT 1 FROM audit_events ae
                WHERE ae.organization_id = l.organization_id
                  AND ae.seq = ${checkpoint.seq}::bigint AND ae.hash = ${checkpoint.head}
             ) AND EXISTS (
               SELECT 1 FROM organization_keys k
                WHERE k.organization_id = l.organization_id
                  AND k.key_id = ${checkpoint.keyId} AND k.status = 'active'
             ) AS "checkpointCurrent",
             EXISTS (
               SELECT 1 FROM unreleased_versions h
                WHERE h.organization_id = l.organization_id AND h.subject = l.subject
                  AND h.release_at <= ${at}::timestamptz
             ) AS "resultDue"
        FROM patient_links l
        LEFT JOIN feed_heads fh ON fh.organization_id = l.organization_id AND fh.subject = l.subject
       WHERE l.organization_id = ${organizationId} AND l.subject = ${subject}
    `,
    );
    const r = rows[0];
    if (!r) return;
    return {
      deviceTokenHash: r.deviceTokenHash,
      recoveryTokenHashes: r.recoveryTokenHashes,
      deviceRevokedAt: isoOrNull(r.deviceRevokedAt),
      feedSeq: Number(r.feedSeq ?? 0),
      checkpointCurrent: r.checkpointCurrent,
      resultDue: r.resultDue,
    };
  });

const recordsInFeedRows = rowsOf({ recordId: Schema.String });

/** Which of these records already have a version in the patient's feed. */
export const recordsInFeed = (
  organizationId: string,
  subject: string,
  recordIds: readonly string[],
): Effect.Effect<Set<string>, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (recordIds.length === 0) return new Set<string>();
    const sql = yield* SqlClient.SqlClient;
    const rows = recordsInFeedRows(
      yield* sql`
      SELECT DISTINCT v.record_id AS "recordId"
        FROM feed_entries f
        JOIN record_versions v ON v.organization_id = f.organization_id AND v.version_id = f.version_id
       WHERE f.organization_id = ${organizationId} AND f.subject = ${subject} AND f.kind = 'record-version'
         AND v.record_id = ANY(${[...recordIds]}::text[])
    `,
    );
    return new Set(rows.map((r) => r.recordId));
  });

const feedHeadRows = rowsOf({ seq: DbBigint });

export const appendFeed = (
  organizationId: string,
  subject: string,
  kind: FeedKind,
  at: string,
  meta: FeedCanonicalMeta = {},
): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = feedHeadRows(
      yield* sql`
      UPDATE feed_heads SET seq = seq + 1
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       RETURNING seq
    `,
    );
    const head = rows[0];
    if (!head) return yield* Effect.die(new Error("no feed head for patient"));
    const seq = Number(head.seq);
    yield* sql`
      INSERT INTO feed_entries
        (organization_id, subject, seq, kind, payload, signed_bytes, signatures, version_id, audit_seq, created_at)
      VALUES
        (${organizationId}, ${subject}, ${seq}::bigint, ${kind},
         ${kind === "consent-ack" ? json(meta.payload) : null}::jsonb,
         ${meta.signedBytes ?? null}, ${meta.signatures ? json(meta.signatures) : null}::jsonb,
         ${meta.versionId ?? null}, ${meta.auditSeq ?? null}::bigint, ${at}::timestamptz)
    `;
    return seq;
  });

/**
 * Appends a batch of feed entries for one patient with a single `feed_heads` increment
 * and a single multi-row `INSERT INTO feed_entries`.
 */
export const appendFeedBatch = (
  organizationId: string,
  subject: string,
  entries: readonly FeedAppendInput[],
): Effect.Effect<number[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (entries.length === 0) return [];
    if (entries.length === 1) {
      const e = entries[0] as FeedAppendInput;
      return [yield* appendFeed(organizationId, subject, e.kind, e.at, e)];
    }
    const sql = yield* SqlClient.SqlClient;
    const count = entries.length;
    const rows = feedHeadRows(
      yield* sql`
      UPDATE feed_heads SET seq = seq + ${count}::bigint
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       RETURNING seq
    `,
    );
    const head = rows[0];
    if (!head) return yield* Effect.die(new Error("no feed head for patient"));
    const endSeq = Number(head.seq);
    const startSeq = endSeq - count + 1;
    const seqs: number[] = [];
    const values = entries.map((e, i) => {
      const seq = startSeq + i;
      seqs.push(seq);
      return sql`(
        ${organizationId}, ${subject}, ${seq}::bigint, ${e.kind},
        ${e.kind === "consent-ack" ? json(e.payload) : null}::jsonb,
        ${e.signedBytes ?? null}, ${e.signatures ? json(e.signatures) : null}::jsonb,
        ${e.versionId ?? null}, ${e.auditSeq ?? null}::bigint, ${e.at}::timestamptz
      )`;
    });
    for (const batch of chunks(values)) {
      yield* sql`
        INSERT INTO feed_entries
          (organization_id, subject, seq, kind, payload, signed_bytes, signatures, version_id, audit_seq, created_at)
        VALUES ${sql.csv(batch)}
      `;
    }
    return seqs;
  });

const readFeedRows = rowsOf({
  seq: DbBigint,
  kind: FeedKind,
  payload: Schema.Unknown,
  signed_bytes: Schema.NullOr(Schema.Uint8Array),
  signatures: Schema.NullOr(DbSignatures),
  header_signed_bytes: Schema.NullOr(Schema.Uint8Array),
  header_signatures: Schema.NullOr(DbSignatures),
  content_bytes: Schema.NullOr(Schema.Uint8Array),
  preimage_bytes: Schema.NullOr(Schema.Uint8Array),
  hash_bytes: Schema.NullOr(Schema.Uint8Array),
});

/**
 * Reads a patient's feed. Record versions and audit events are joined by primary key to their
 * immutable source tables (avoiding unindexed bytea joins, duplicate storage, and SHA-384
 * re-hashing); access requests and status assertions are rebuilt from their stored signed bytes.
 *
 * Every version of a record retracted as wrong-patient is withheld (before `LIMIT`, so pages stay
 * full and the device cursor advances past them). Storage stays immutable and the signed retraction
 * is still served.
 */
export const readFeed = (
  organizationId: string,
  subject: string,
  after: number,
  limit = 500,
): Effect.Effect<FeedEntry[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = readFeedRows(
      yield* sql`
      SELECT f.seq, f.kind, f.payload,
             f.signed_bytes, f.signatures,
             rv.header_signed_bytes, rv.header_signatures, rv.content_canonical_bytes AS content_bytes,
             ae.preimage_bytes, ae.hash_bytes
        FROM feed_entries f
        LEFT JOIN record_versions rv
          ON f.version_id IS NOT NULL AND rv.organization_id = f.organization_id AND rv.version_id = f.version_id
        LEFT JOIN audit_events ae
          ON f.audit_seq IS NOT NULL AND ae.organization_id = f.organization_id AND ae.seq = f.audit_seq
       WHERE f.organization_id = ${organizationId} AND f.subject = ${subject} AND f.seq > ${after}::bigint
         AND NOT EXISTS (
           SELECT 1 FROM record_status_assertions s
            WHERE f.version_id IS NOT NULL AND s.organization_id = f.organization_id
              AND s.record_id = rv.record_id AND s.status = 'retracted-wrong-patient'
         )
       ORDER BY f.seq
       LIMIT ${limit}
    `,
    );
    return rows.map((r): FeedEntry => {
      const seq = Number(r.seq);
      const missing = () => {
        throw new Error(`feed entry ${seq} (${r.kind}) has no stored bytes`);
      };
      switch (r.kind) {
        case "access-request":
          if (!r.signed_bytes || !r.signatures) return missing();
          return {
            seq,
            kind: r.kind,
            payload: fromSignedBytes<AccessRequest>(r.signed_bytes, r.signatures, "access-request"),
          } as FeedEntry;
        case "record-version":
          if (!r.header_signed_bytes || !r.header_signatures || !r.content_bytes) return missing();
          return {
            seq,
            kind: r.kind,
            payload: {
              header: fromSignedBytes<RecordVersionHeader>(
                r.header_signed_bytes,
                r.header_signatures,
                "record-version",
              ),
              content: fromCanonicalBytes<RecordContent>(r.content_bytes),
            },
          } as FeedEntry;
        case "status-assertion":
          if (!r.signed_bytes || !r.signatures) return missing();
          return {
            seq,
            kind: r.kind,
            payload: fromSignedBytes<StatusAssertion>(r.signed_bytes, r.signatures, "status"),
          } as FeedEntry;
        case "audit-event": {
          if (!r.preimage_bytes || !r.hash_bytes) return missing();
          const preimage = toUint8Array(r.preimage_bytes);
          const hash = base64urlEncode(toUint8Array(r.hash_bytes)) as Digest;
          const event = { ...fromCanonicalBytes<Omit<AuditEvent, "hash">>(preimage), hash };
          return { seq, kind: r.kind, payload: event } as FeedEntry;
        }
        default:
          return { seq, kind: r.kind, payload: r.payload } as FeedEntry;
      }
    });
  });
