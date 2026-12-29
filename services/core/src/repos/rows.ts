import { parseJson, parseSignedBytesBody, Signature, type Signed, type Typed } from "@glanis/domain";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

/** A `timestamptz` as the drivers return it. Pass it to `iso`. */
export const DbTimestamp = Schema.Union([Schema.Date, Schema.String]);
/** A `bigint` as the drivers return it. Pass it to `Number`. */
export const DbBigint = Schema.Union([Schema.Int, Schema.BigInt]);
export const DbSignatures = Schema.Array(Signature);

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

/**
 * Checks the rows of one statement against the columns it selects, and drops any other column. A mismatch is a
 * bug in the statement or its migration, so it throws (a defect in Effect code). The error names columns only:
 * rows hold clinical data, and defects are logged.
 */
export const rowsOf = <const F extends { readonly [column: string]: Schema.Codec<unknown, unknown> }>(columns: F) => {
  const decode = Schema.decodeUnknownResult(Schema.Array(Schema.Struct(columns)));
  return (rows: readonly unknown[]): readonly Schema.Struct<F>["Type"][] => {
    const result = decode(rows);
    if (Result.isSuccess(result)) return result.success;
    const { issues } = formatIssue(result.failure.issue);
    const paths = issues.map((issue) => (issue.path ?? []).map(String).join("."));
    throw new Error(`Rows do not match their schema at ${[...new Set(paths)].join(", ")}`);
  };
};

/** Small helpers shared by repositories. */
export const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
export const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));
export const json = (v: unknown) => JSON.stringify(v);
export const toUint8Array = (v: unknown): Uint8Array => {
  if (v instanceof Uint8Array) return v;
  throw new Error(`Expected BYTEA Uint8Array, received ${typeof v}`);
};

/** Reconstructs a `Signed<T>` strictly from exact stored `BYTEA` signed bytes + signatures. */
export const fromSignedBytes = <T extends Typed>(
  signedBytes: unknown,
  signatures: readonly Signature[],
  expectedType: string,
): Signed<T> => ({
  body: parseSignedBytesBody<T>(toUint8Array(signedBytes), expectedType),
  signatures,
});

/** Reconstructs a JSON value strictly from exact stored canonical `BYTEA` bytes. */
export const fromCanonicalBytes = <T>(bytes: unknown): T => parseJson(toUint8Array(bytes)) as T;

/** Safe row chunk size for multi-row INSERTs (stays well below PostgreSQL's 65,535 bind parameter limit). */
const BATCH_CHUNK_SIZE = 500;

export function* chunks<T>(items: readonly T[]): Generator<readonly T[]> {
  for (let i = 0; i < items.length; i += BATCH_CHUNK_SIZE) {
    yield items.slice(i, i + BATCH_CHUNK_SIZE);
  }
}
