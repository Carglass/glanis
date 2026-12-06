import { parseJson, parseSignedBytesBody, type Signature, type Signed, type Typed } from "@glanis/domain";

/** Small helpers shared by repositories. */
export const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
export const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));
export const json = (v: unknown) => JSON.stringify(v);
export const toUint8Array = (v: unknown): Uint8Array => {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  throw new Error(`Expected BYTEA Uint8Array, received ${typeof v}`);
};

/** Reconstructs a `Signed<T>` strictly from exact stored `BYTEA` signed bytes + signatures (ADR-0009 §8). */
export const fromSignedBytes = <T extends Typed>(
  signedBytes: unknown,
  signatures: readonly Signature[],
  expectedType?: string,
): Signed<T> => ({
  body: parseSignedBytesBody<T>(toUint8Array(signedBytes), expectedType),
  signatures,
});

/** Reconstructs a JSON value strictly from exact stored canonical `BYTEA` bytes (ADR-0009 §8). */
export const fromCanonicalBytes = <T>(bytes: unknown): T => parseJson(toUint8Array(bytes)) as T;
