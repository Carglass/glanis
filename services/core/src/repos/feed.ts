import type { FeedEntry } from "@glanis/api-contract";
import {
  type AccessRequest,
  type AuditEvent,
  Crypto,
  digest,
  type RecordContent,
  type RecordVersionHeader,
  type Signature,
  type StatusAssertion,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { fromCanonicalBytes, fromSignedBytes, json, toUint8Array } from "./rows";

export type FeedKind = FeedEntry["kind"];

export interface FeedCanonicalMeta {
  readonly signedBytes?: Uint8Array;
  readonly signatures?: readonly Signature[];
  readonly preimageBytes?: Uint8Array;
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

/** Current feed head sequence for one patient (single primary-key lookup). */
export const feedHeadSeq = (
  organizationId: string,
  subject: string,
): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ seq: number | bigint }>`
      SELECT seq FROM feed_heads
       WHERE organization_id = ${organizationId} AND subject = ${subject}
    `;
    return Number(rows[0]?.seq ?? 0);
  });

export const appendFeed = (
  organizationId: string,
  subject: string,
  kind: FeedKind,
  payload: unknown,
  at: string,
  canonical: FeedCanonicalMeta = {},
): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ seq: number | bigint }>`
      UPDATE feed_heads SET seq = seq + 1
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       RETURNING seq
    `;
    const head = rows[0];
    if (!head) return yield* Effect.die(new Error("no feed head for patient"));
    const seq = Number(head.seq);
    yield* sql`
      INSERT INTO feed_entries
        (organization_id, subject, seq, kind, payload, signed_bytes, signatures, preimage_bytes, created_at)
      VALUES
        (${organizationId}, ${subject}, ${seq}::bigint, ${kind}, ${json(payload)}::jsonb,
         ${canonical.signedBytes ?? null}, ${canonical.signatures ? json(canonical.signatures) : null}::jsonb,
         ${canonical.preimageBytes ?? null}, ${at}::timestamptz)
    `;
    return seq;
  });

/**
 * Reads a patient's feed. Signed and hashed entries are rebuilt from their stored bytes, never from the
 * `payload` jsonb projection: access requests from the entry's signed bytes, record versions
 * from the header's signed bytes and the record's stored canonical content, audit events from their hash
 * preimage. Consent acknowledgements are not signed and are served as stored.
 *
 * Every version of a record retracted as wrong-patient is withheld (before `LIMIT`, so pages stay full and
 * the device cursor advances past them). Storage stays immutable and the signed retraction is still served.
 */
export const readFeed = (
  organizationId: string,
  subject: string,
  after: number,
  limit = 500,
): Effect.Effect<FeedEntry[], SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const crypto = yield* Crypto;
    const rows = yield* sql<{
      seq: number | bigint;
      kind: FeedKind;
      payload: unknown;
      signed_bytes: Uint8Array | null;
      signatures: Signature[] | null;
      preimage_bytes: Uint8Array | null;
      content_bytes: Uint8Array | null;
    }>`
      SELECT f.seq, f.kind,
             CASE WHEN f.kind = 'consent-ack' THEN f.payload ELSE NULL END AS payload,
             f.signed_bytes, f.signatures, f.preimage_bytes,
             rv.content_canonical_bytes AS content_bytes
        FROM feed_entries f
        LEFT JOIN record_versions rv
          ON f.kind = 'record-version' AND rv.organization_id = f.organization_id
         AND rv.header_signed_bytes = f.signed_bytes
       WHERE f.organization_id = ${organizationId} AND f.subject = ${subject} AND f.seq > ${after}::bigint
         AND NOT EXISTS (
           SELECT 1 FROM record_status_assertions s
            WHERE f.kind = 'record-version' AND s.organization_id = f.organization_id
              AND s.record_id = rv.record_id AND s.status = 'retracted-wrong-patient'
         )
       ORDER BY f.seq
       LIMIT ${limit}
    `;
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
          if (!r.signed_bytes || !r.signatures || !r.content_bytes) return missing();
          return {
            seq,
            kind: r.kind,
            payload: {
              header: fromSignedBytes<RecordVersionHeader>(r.signed_bytes, r.signatures, "record-version"),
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
          if (!r.preimage_bytes) return missing();
          const preimage = toUint8Array(r.preimage_bytes);
          const event = { ...fromCanonicalBytes<Omit<AuditEvent, "hash">>(preimage), hash: digest(crypto, preimage) };
          return { seq, kind: r.kind, payload: event } as FeedEntry;
        }
        default:
          return { seq, kind: r.kind, payload: r.payload } as FeedEntry;
      }
    });
  });
