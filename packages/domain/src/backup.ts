import * as Data from "effect/Data";
import { CanonicalizationError, canonicalBytes, parseJson } from "./canonical";
import { AES_256_GCM, type CryptoShape, ML_KEM_1024 } from "./crypto";
import { base64urlDecode, base64urlEncode, bytesEqual, concatBytes, utf8Encode } from "./encoding";
import { isIsoDateTime } from "./primitives";
import { RECOVERY_PSK_LENGTH, RECOVERY_SALT_LENGTH } from "./recovery";

/**
 * The patient backup container (ADR-0010 §3), used by `glanis-backup/v1` and the local
 * `glanis-dmk-envelope/v1`:
 *
 * ```
 * header = { format, kdf: { alg: "argon2id", salt }, kem: { alg: "ML-KEM-1024", ciphertext }, createdAt }
 * H      = SHA-384(JCS(header))
 * key    = HKDF-SHA-384(ikm = ss ‖ psk, salt = H, info = header.format, 32)
 * chunk i = AES-256-GCM(key, nonce = 0x00000000 ‖ uint64be(i), aad = H ‖ uint64be(i) ‖ final_i, plaintext_i)
 * file   = "GLNSBK01" ‖ uint32be(len(JCS(header))) ‖ JCS(header) ‖ (uint32be(len(ct_i ‖ tag_i)) ‖ ct_i ‖ tag_i)*
 * ```
 *
 * Plaintext chunks are exactly 1 MiB except the last (0 to 1 MiB); exactly one final chunk, then end of file.
 */

export const BACKUP_MAGIC = utf8Encode("GLNSBK01");
export const BACKUP_FORMAT = "glanis-backup/v1" as const;
export const DMK_ENVELOPE_FORMAT = "glanis-dmk-envelope/v1" as const;
export type ContainerFormat = typeof BACKUP_FORMAT | typeof DMK_ENVELOPE_FORMAT;
export const CONTAINER_FORMATS: readonly ContainerFormat[] = [BACKUP_FORMAT, DMK_ENVELOPE_FORMAT];

export const BACKUP_CHUNK_SIZE = 1024 * 1024;
/** Largest framed chunk: a full plaintext chunk plus the GCM tag. Checked before anything is allocated. */
export const MAX_FRAMED_CHUNK = BACKUP_CHUNK_SIZE + AES_256_GCM.tagLength;
/** The v1 header is about 2.3 KB (the ML-KEM-1024 ciphertext dominates): anything near this is not v1. */
export const MAX_HEADER_LENGTH = 8 * 1024;

export interface ContainerHeader {
  readonly format: ContainerFormat;
  readonly kdf: { readonly alg: "argon2id"; readonly salt: string };
  readonly kem: { readonly alg: "ML-KEM-1024"; readonly ciphertext: string };
  readonly createdAt: string;
}

export type BackupFailure =
  | "bad-magic"
  | "header-too-large"
  | "header-invalid"
  | "header-not-canonical"
  | "unknown-format"
  | "wrong-format"
  | "chunk-too-large"
  | "chunk-invalid"
  | "chunk-auth-failed"
  | "chunk-size-invalid"
  | "missing-final"
  | "trailing-data"
  | "truncated"
  | "locked";

export class BackupError extends Data.TaggedError("BackupError")<{
  readonly reason: BackupFailure;
  readonly message: string;
}> {}

const fail = (reason: BackupFailure, message: string): never => {
  throw new BackupError({ reason, message });
};

function uint32be(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

/** `uint64be(i)` as two 32-bit halves: no BigInt, so it runs the same on Hermes. */
function uint64be(i: number): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(i / 0x1_0000_0000));
  view.setUint32(4, i >>> 0);
  return out;
}

const chunkNonce = (i: number) => concatBytes(new Uint8Array(4), uint64be(i));
const chunkAad = (headerHash: Uint8Array, i: number, final: boolean) =>
  concatBytes(headerHash, uint64be(i), new Uint8Array([final ? 1 : 0]));

/** The chunk key: binds the KEM secret, the recovery `psk`, the exact header and its purpose. */
function chunkKey(
  crypto: CryptoShape,
  sharedSecret: Uint8Array,
  psk: Uint8Array,
  headerHash: Uint8Array,
  format: string,
) {
  if (psk.length !== RECOVERY_PSK_LENGTH) fail("locked", "The recovery pre-shared key is 32 bytes");
  return crypto.hkdf(concatBytes(sharedSecret, psk), headerHash, utf8Encode(format), AES_256_GCM.keyLength);
}

/** Strict v1 header validation: exact member sets, known format, lengths of the binary fields. */
export function parseContainerHeader(bytes: Uint8Array, expectedFormat: ContainerFormat): ContainerHeader {
  let value: unknown;
  try {
    value = parseJson(bytes);
  } catch (e) {
    return fail(
      "header-invalid",
      `The header is not strict JSON: ${e instanceof CanonicalizationError ? e.reason : e}`,
    );
  }
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const exactKeys = (v: Record<string, unknown>, keys: readonly string[], where: string) => {
    const actual = Object.keys(v).sort();
    const wanted = [...keys].sort();
    if (actual.length !== wanted.length || actual.some((k, i) => k !== wanted[i])) {
      fail("header-invalid", `${where} must have exactly the members ${wanted.join(", ")}`);
    }
  };
  if (!isObject(value)) return fail("header-invalid", "The header is not an object");
  const format = value.format;
  if (typeof format !== "string" || !(CONTAINER_FORMATS as readonly string[]).includes(format)) {
    return fail("unknown-format", `Unknown container format ${JSON.stringify(format)}`);
  }
  if (format !== expectedFormat) return fail("wrong-format", `Expected ${expectedFormat}, found ${format}`);
  exactKeys(value, ["format", "kdf", "kem", "createdAt"], "header");
  const { kdf, kem, createdAt } = value;
  if (!isObject(kdf) || !isObject(kem)) return fail("header-invalid", "kdf and kem must be objects");
  exactKeys(kdf, ["alg", "salt"], "header.kdf");
  exactKeys(kem, ["alg", "ciphertext"], "header.kem");
  if (kdf.alg !== "argon2id") fail("header-invalid", "header.kdf.alg must be argon2id");
  if (kem.alg !== "ML-KEM-1024") fail("header-invalid", "header.kem.alg must be ML-KEM-1024");
  const decodes = (v: unknown, length: number) => {
    try {
      return typeof v === "string" && base64urlDecode(v).length === length;
    } catch {
      return false;
    }
  };
  if (!decodes(kdf.salt, RECOVERY_SALT_LENGTH)) fail("header-invalid", "header.kdf.salt must be 16 bytes");
  if (!decodes(kem.ciphertext, ML_KEM_1024.ciphertextLength)) {
    fail("header-invalid", "header.kem.ciphertext must be an ML-KEM-1024 ciphertext");
  }
  if (typeof createdAt !== "string" || !isIsoDateTime(createdAt)) {
    fail("header-invalid", "header.createdAt must be an RFC 3339 date-time");
  }
  // The header hash covers these exact bytes: only the one canonical encoding is accepted.
  if (!bytesEqual(canonicalBytes(value), bytes)) fail("header-not-canonical", "The header is not in JCS form");
  return value as unknown as ContainerHeader;
}

export type ContainerWriterOptions = {
  readonly format: ContainerFormat;
  /** The recovery salt (16 bytes) the reader needs for Argon2id. */
  readonly salt: Uint8Array;
  readonly psk: Uint8Array;
  readonly createdAt: string;
} & (
  | {
      /** `rpk`, the recovery ML-KEM-1024 public key. */
      readonly recoveryPublicKey: Uint8Array;
      readonly encapsulation?: undefined;
    }
  | {
      readonly recoveryPublicKey?: Uint8Array;
      /** Test vectors only: a fixed encapsulation. Normal use encapsulates afresh, so every container has its own key. */
      readonly encapsulation: { readonly ciphertext: Uint8Array; readonly sharedSecret: Uint8Array };
    }
);

const EMPTY_BYTES = new Uint8Array(0);

/** Concatenates byte arrays without spreading them into call arguments (safe for millions of tiny slices). */
function joinBytes(parts: readonly Uint8Array[], totalLength?: number): Uint8Array {
  let len = totalLength;
  if (len === undefined) {
    len = 0;
    for (let i = 0; i < parts.length; i++) len += (parts[i] as Uint8Array).length;
  }
  const out = new Uint8Array(len);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as Uint8Array;
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Streams a container out: `start()` once, then `push()` plaintext as it is produced; it comes back as
 * framed chunks whenever 1 MiB has accumulated. `finish()` frames the final chunk. Nothing larger than
 * one chunk is ever held.
 */
export class ContainerWriter {
  private readonly key: Uint8Array;
  private readonly headerBytes: Uint8Array;
  private readonly headerHash: Uint8Array;
  private pending: Uint8Array[] = [];
  private pendingLength = 0;
  private index = 0;
  private state: "new" | "open" | "done" = "new";

  constructor(
    private readonly crypto: CryptoShape,
    options: ContainerWriterOptions,
  ) {
    if (options.salt.length !== RECOVERY_SALT_LENGTH) fail("header-invalid", "The recovery salt is 16 bytes");
    const { ciphertext, sharedSecret } = options.encapsulation ?? crypto.encapsulate(options.recoveryPublicKey);
    const header: ContainerHeader = {
      format: options.format,
      kdf: { alg: "argon2id", salt: base64urlEncode(options.salt) },
      kem: { alg: "ML-KEM-1024", ciphertext: base64urlEncode(ciphertext) },
      createdAt: options.createdAt,
    };
    this.headerBytes = canonicalBytes(header);
    this.headerHash = crypto.hash(this.headerBytes);
    this.key = chunkKey(crypto, sharedSecret, options.psk, this.headerHash, options.format);
  }

  /** `"GLNSBK01" ‖ uint32be(len) ‖ JCS(header)`. */
  start(): Uint8Array {
    if (this.state !== "new") fail("header-invalid", "The header was already written");
    this.state = "open";
    return concatBytes(BACKUP_MAGIC, uint32be(this.headerBytes.length), this.headerBytes);
  }

  /** Buffers plaintext; returns any chunks that became full (each exactly 1 MiB of plaintext). */
  push(data: Uint8Array): Uint8Array[] {
    if (this.state !== "open") fail("missing-final", "The container is not open for writing");
    const out: Uint8Array[] = [];
    let offset = 0;
    while (offset < data.length) {
      // A full chunk is only sealed once more data follows it: the last chunk must carry the final flag.
      if (this.pendingLength === BACKUP_CHUNK_SIZE) out.push(this.seal(false));
      const take = Math.min(BACKUP_CHUNK_SIZE - this.pendingLength, data.length - offset);
      // Copy into writer-owned storage: Node Buffer.slice() returns a view, so callers reusing a buffer could mutate pending bytes.
      const copy = new Uint8Array(take);
      copy.set(data.subarray(offset, offset + take));
      this.pending.push(copy);
      this.pendingLength += take;
      offset += take;
    }
    return out;
  }

  /** Seals what is left (0 to 1 MiB) as the one final chunk. */
  finish(): Uint8Array {
    if (this.state !== "open") fail("missing-final", "The container is not open for writing");
    try {
      return this.seal(true);
    } finally {
      this.destroy();
    }
  }

  /** Ends an interrupted export without sealing a partial backup. Only writer-owned buffers are wiped. */
  destroy(): void {
    this.state = "done";
    this.key.fill(0);
    for (const part of this.pending) part.fill(0);
    this.pending = [];
    this.pendingLength = 0;
  }

  private seal(final: boolean): Uint8Array {
    if (!final && this.pendingLength !== BACKUP_CHUNK_SIZE) fail("chunk-size-invalid", "Non-final chunks are 1 MiB");
    const plaintext = joinBytes(this.pending, this.pendingLength);
    for (const part of this.pending) part.fill(0);
    this.pending = [];
    this.pendingLength = 0;
    const i = this.index++;
    try {
      const sealed = this.crypto.aeadEncrypt(this.key, chunkNonce(i), plaintext, chunkAad(this.headerHash, i, final));
      return concatBytes(uint32be(sealed.length), sealed);
    } finally {
      plaintext.fill(0);
    }
  }
}

export interface ContainerKeys {
  /** The 64-byte ML-KEM-1024 seed that gives `rsk`. */
  readonly kemSeed: Uint8Array;
  readonly psk: Uint8Array;
}

export type ReaderEvent =
  | { readonly kind: "header"; readonly header: ContainerHeader; readonly salt: Uint8Array }
  | { readonly kind: "chunk"; readonly index: number; readonly plaintext: Uint8Array; readonly final: boolean };

/**
 * Reads a container incrementally. Feed bytes with `push()` and drain `next()`:
 * - the header comes first; the caller derives the recovery keys from its salt and calls `unlock()`;
 * - every chunk is authenticated before its plaintext is returned;
 * - `end()` must be called at end of input, and fails unless exactly one final chunk was read and
 *   nothing follows it.
 *
 * Plaintext returned before `end()` succeeds is not yet a complete container: callers stage it
 * and only promote it after `end()` (ADR-0010 §3 "Restoring").
 */
export class ContainerReader {
  private buffer: Uint8Array[] = [];
  private headChunk = 0;
  private headOffset = 0;
  private buffered = 0;
  private header: ContainerHeader | undefined;
  private headerHash: Uint8Array | undefined;
  private key: Uint8Array | undefined;
  private index = 0;
  private finalSeen = false;

  constructor(
    private readonly crypto: CryptoShape,
    private readonly expectedFormat: ContainerFormat,
  ) {}

  push(data: Uint8Array): void {
    if (data.length === 0) return;
    if (this.finalSeen) fail("trailing-data", "Data follows the final chunk");
    this.buffer.push(data);
    this.buffered += data.length;
  }

  /** Derives the chunk key once the header is known. */
  unlock(keys: ContainerKeys): void {
    if (!this.header || !this.headerHash)
      throw new BackupError({ reason: "locked", message: "The header has not been read yet" });
    const ciphertext = base64urlDecode(this.header.kem.ciphertext);
    const sharedSecret = this.crypto.decapsulate(keys.kemSeed, ciphertext);
    this.key = chunkKey(this.crypto, sharedSecret, keys.psk, this.headerHash, this.header.format);
  }

  /** The next header or chunk, or `null` when more input is needed. */
  next(): ReaderEvent | null {
    if (!this.header) {
      const prefix = this.peek(BACKUP_MAGIC.length + 4);
      if (!prefix) return null;
      if (!bytesEqual(prefix.subarray(0, BACKUP_MAGIC.length), BACKUP_MAGIC)) {
        return fail("bad-magic", "Not a Glanis backup container");
      }
      const length = new DataView(prefix.buffer, prefix.byteOffset).getUint32(BACKUP_MAGIC.length);
      if (length > MAX_HEADER_LENGTH) return fail("header-too-large", `Header of ${length} bytes`);
      const all = this.peek(BACKUP_MAGIC.length + 4 + length);
      if (!all) return null;
      this.take(BACKUP_MAGIC.length + 4 + length);
      const headerBytes = all.subarray(BACKUP_MAGIC.length + 4);
      const header = parseContainerHeader(headerBytes, this.expectedFormat);
      this.header = header;
      this.headerHash = this.crypto.hash(headerBytes);
      return { kind: "header", header, salt: base64urlDecode(header.kdf.salt) };
    }
    if (this.finalSeen) {
      if (this.buffered > 0) fail("trailing-data", "Data follows the final chunk");
      return null;
    }
    if (!this.key || !this.headerHash) return fail("locked", "Call unlock() with the recovery keys first");
    const prefix = this.peek(4);
    if (!prefix) return null;
    const length = new DataView(prefix.buffer, prefix.byteOffset).getUint32(0);
    if (length > MAX_FRAMED_CHUNK) return fail("chunk-too-large", `Chunk of ${length} bytes`);
    if (length < AES_256_GCM.tagLength) return fail("chunk-invalid", `Chunk of ${length} bytes has no tag`);
    const framed = this.peek(4 + length);
    if (!framed) return null;
    this.take(4 + length);
    const sealed = framed.subarray(4);
    const i = this.index;
    // The final flag is not stored: the chunk authenticates under exactly one of the two AADs.
    let plaintext: Uint8Array | undefined;
    let final = false;
    for (const candidate of [false, true]) {
      try {
        plaintext = this.crypto.aeadDecrypt(this.key, chunkNonce(i), sealed, chunkAad(this.headerHash, i, candidate));
        final = candidate;
        break;
      } catch {
        // Try the other flag; neither authenticating is a forged, reordered or spliced chunk.
      }
    }
    if (!plaintext) return fail("chunk-auth-failed", `Chunk ${i} does not authenticate`);
    if (!final && plaintext.length !== BACKUP_CHUNK_SIZE) {
      return fail("chunk-size-invalid", `Non-final chunk ${i} holds ${plaintext.length} bytes, not 1 MiB`);
    }
    this.index++;
    if (final) {
      this.finalSeen = true;
      if (this.buffered > 0) fail("trailing-data", "Data follows the final chunk");
    }
    return { kind: "chunk", index: i, plaintext, final };
  }

  /** At end of input: the container is complete only with its final chunk and nothing after it. */
  end(): void {
    if (this.next() !== null) fail("missing-final", "Unread chunks remain: drain next() before end()");
    if (!this.header) fail("truncated", "The container ends before its header");
    if (this.buffered > 0) fail(this.finalSeen ? "trailing-data" : "truncated", "The container ends mid-chunk");
    if (!this.finalSeen) fail("missing-final", "The container ends without its final chunk");
  }

  private peek(n: number): Uint8Array | null {
    if (this.buffered < n) return null;
    if (n === 0) return new Uint8Array(0);
    const first = this.buffer[this.headChunk] as Uint8Array;
    if (first.length - this.headOffset >= n) {
      return first.subarray(this.headOffset, this.headOffset + n);
    }
    const out = new Uint8Array(n);
    let copied = 0;
    let idx = this.headChunk;
    let off = this.headOffset;
    while (copied < n) {
      const chunk = this.buffer[idx] as Uint8Array;
      const take = Math.min(n - copied, chunk.length - off);
      out.set(chunk.subarray(off, off + take), copied);
      copied += take;
      idx++;
      off = 0;
    }
    return out;
  }

  private take(n: number): void {
    let remaining = n;
    while (remaining > 0) {
      const chunk = this.buffer[this.headChunk] as Uint8Array;
      const avail = chunk.length - this.headOffset;
      if (remaining < avail) {
        this.headOffset += remaining;
        remaining = 0;
      } else {
        remaining -= avail;
        // Release the consumed input chunk immediately so large streamed arrays do not accumulate until compaction.
        this.buffer[this.headChunk] = EMPTY_BYTES;
        this.headChunk++;
        this.headOffset = 0;
      }
    }
    this.buffered -= n;
    if (this.headChunk >= this.buffer.length) {
      this.buffer = [];
      this.headChunk = 0;
      this.headOffset = 0;
    } else if (this.headChunk > 1024 && this.headChunk * 2 >= this.buffer.length) {
      this.buffer = this.buffer.slice(this.headChunk);
      this.headChunk = 0;
    }
  }
}

/** Seals `payload` as a complete container in memory (the DMK envelope, small backups, vectors). */
export function sealContainer(crypto: CryptoShape, options: ContainerWriterOptions, payload: Uint8Array): Uint8Array {
  const writer = new ContainerWriter(crypto, options);
  return concatBytes(writer.start(), ...writer.push(payload), writer.finish());
}

/**
 * Opens a complete in-memory container. `keysFor` gets the header salt and returns the recovery keys
 * (normally after Argon2id). Returns the header and the whole plaintext.
 */
export async function openContainer(
  crypto: CryptoShape,
  format: ContainerFormat,
  bytes: Uint8Array,
  keysFor: (salt: Uint8Array, header: ContainerHeader) => ContainerKeys | Promise<ContainerKeys>,
): Promise<{ header: ContainerHeader; plaintext: Uint8Array }> {
  const reader = new ContainerReader(crypto, format);
  reader.push(bytes);
  const first = reader.next();
  if (first?.kind !== "header") return fail("truncated", "The container ends before its header");
  reader.unlock(await keysFor(first.salt, first.header));
  const parts: Uint8Array[] = [];
  for (let e = reader.next(); e !== null; e = reader.next()) if (e.kind === "chunk") parts.push(e.plaintext);
  reader.end();
  return { header: first.header, plaintext: joinBytes(parts) };
}

/** `openContainer` with keys already at hand: synchronous, for the conformance runner. */
export function openContainerSync(
  crypto: CryptoShape,
  format: ContainerFormat,
  bytes: Uint8Array,
  keys: ContainerKeys,
): { header: ContainerHeader; plaintext: Uint8Array } {
  const reader = new ContainerReader(crypto, format);
  reader.push(bytes);
  const first = reader.next();
  if (first?.kind !== "header") return fail("truncated", "The container ends before its header");
  reader.unlock(keys);
  const parts: Uint8Array[] = [];
  for (let e = reader.next(); e !== null; e = reader.next()) if (e.kind === "chunk") parts.push(e.plaintext);
  reader.end();
  return { header: first.header, plaintext: joinBytes(parts) };
}
