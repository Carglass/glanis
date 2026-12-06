import { randomBytes } from "@noble/hashes/utils.js";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import { canonicalBytes, parseJson } from "./canonical";
import { base64urlDecode, base64urlEncode, bytesToHex, concatBytes, utf8Decode, utf8Encode } from "./encoding";
import { type Digest, KeyId, type PublicKey, SignatureValue, type SigningSeed } from "./primitives";

/** The one signature algorithm on the allow-list (ADR-0009 §1, §3). Anything else is rejected, never downgraded. */
export const SIGNATURE_ALGORITHM = "ML-DSA-87" as const;
export type SignatureAlgorithm = typeof SIGNATURE_ALGORITHM;

export const ML_DSA_87 = { seedLength: 32, publicKeyLength: 2592, signatureLength: 4627 } as const;
export const ML_KEM_1024 = {
  seedLength: 64,
  publicKeyLength: 1568,
  ciphertextLength: 1568,
  sharedSecretLength: 32,
} as const;
export const AES_256_GCM = { keyLength: 32, nonceLength: 12, tagLength: 16 } as const;
/**
 * The inputs both backends accept: RFC 5869 caps the output at 255 blocks,
 * and Node's OpenSSL caps `info` at 1024 bytes, so the noble backend is held
 * to the same limit rather than answering where Node would throw.
 */
export const HKDF_SHA_384 = { maxInfoLength: 1024, maxLength: 255 * 48 } as const;

/** Domain-separation label of the key ID (ADR-0009 §3). */
export const KEY_ID_LABEL = "glanis/keyid/v1";
/** Version prefix of every signing input: `glanis/v2/<type>\n` (ADR-0009 §3). */
export const SIGNING_DOMAIN = "glanis/v2";

export const Signature = Schema.Struct({
  alg: Schema.Literal(SIGNATURE_ALGORITHM),
  keyId: KeyId,
  sig: SignatureValue,
});
export type Signature = typeof Signature.Type;

/** Every signed object carries a `type` that is bound into the signing input. */
export interface Typed {
  readonly type: string;
}

/** A signed object: the body is signed as `glanis/v2/<type>\n` ‖ JCS(body). */
export interface Signed<T extends Typed> {
  readonly body: T;
  readonly signatures: readonly Signature[];
}

/** Schema of a signed object with the given body. A delivery binding carries two signatures; at most four are accepted. */
export const Signed = <S extends Schema.Top>(body: S) =>
  Schema.Struct({ body, signatures: Schema.Array(Signature).check(Schema.isMinLength(1), Schema.isMaxLength(4)) });

export interface SigningKeyPair {
  readonly seed: SigningSeed;
  readonly publicKey: PublicKey;
}

export interface KemKeyPair {
  /** The 64-byte `d ‖ z` seed. */
  readonly seed: Uint8Array;
  readonly publicKey: Uint8Array;
}

export class CryptoError extends Data.TaggedError("CryptoError")<{
  readonly reason: string;
  readonly message: string;
}> {}

/**
 * Raw primitives a backend provides. `makeCrypto` adds length checks,
 * encodings, the Glanis signing input, key IDs and the verification cache,
 * so both backends share every protocol rule.
 */
export interface CryptoBackend {
  readonly name: string;
  sha384(data: Uint8Array): Uint8Array;
  hkdfSha384(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array;
  randomBytes(length: number): Uint8Array;
  mlDsa87PublicKey(seed: Uint8Array): Uint8Array;
  /** Pure ML-DSA-87 with an empty context string, hedged. */
  mlDsa87Sign(seed: Uint8Array, message: Uint8Array): Uint8Array;
  mlDsa87Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
  mlKem1024PublicKey(seed: Uint8Array): Uint8Array;
  mlKem1024Encapsulate(publicKey: Uint8Array): { sharedSecret: Uint8Array; ciphertext: Uint8Array };
  mlKem1024Decapsulate(seed: Uint8Array, ciphertext: Uint8Array): Uint8Array;
  /** Returns `ciphertext ‖ tag`. */
  aes256GcmEncrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array;
  /** Throws when authentication fails. */
  aes256GcmDecrypt(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array;
}

/** The Glanis cryptography service (ADR-0008 §3, ADR-0009 §6). All operations are synchronous. */
export interface CryptoShape {
  readonly backend: string;
  /** SHA-384. */
  hash(data: Uint8Array): Uint8Array;
  /** HKDF-SHA-384 (RFC 5869). */
  hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array;
  /** CSPRNG output. */
  randomBytes(length: number): Uint8Array;
  /** Key ID of an ML-DSA-87 public key (raw bytes or base64url). */
  keyIdOf(publicKey: Uint8Array | PublicKey): KeyId;
  /** A fresh ML-DSA-87 key pair, or the one derived from `seed`. */
  generateSigningKeyPair(seed?: Uint8Array): SigningKeyPair;
  publicKeyFromSeed(seed: SigningSeed | Uint8Array): PublicKey;
  /** Raw ML-DSA-87 signature over `message`, empty context. */
  signMessage(seed: SigningSeed | Uint8Array, message: Uint8Array): Uint8Array;
  /** Raw ML-DSA-87 verification. Wrong lengths are a failed verification, not an error. */
  verifyMessage(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
  /** Signs `body` with the Glanis signing input (ADR-0009 §3). */
  sign(body: Typed, seed: SigningSeed): Signature;
  /** Applies every verification rule of ADR-0009 §3 to one signature over `body` by `publicKey`. */
  verify(body: Typed, signature: Signature, publicKey: PublicKey): boolean;
  /** A fresh ML-KEM-1024 key pair, or the one derived from a 64-byte seed. */
  generateKemKeyPair(seed?: Uint8Array): KemKeyPair;
  encapsulate(publicKey: Uint8Array): { sharedSecret: Uint8Array; ciphertext: Uint8Array };
  decapsulate(seed: Uint8Array, ciphertext: Uint8Array): Uint8Array;
  /** AES-256-GCM, 96-bit nonce, 128-bit tag. Returns `ciphertext ‖ tag`. */
  aeadEncrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array): Uint8Array;
  /** Fails with `CryptoError` when the tag, nonce, key or AAD do not authenticate. */
  aeadDecrypt(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, aad?: Uint8Array): Uint8Array;
}

/** The `Crypto` service tag. Layers: `CryptoNobleLive` (here), `CryptoNodeLive` (`services/core`). */
export class Crypto extends Context.Service<Crypto, CryptoShape>()("glanis/Crypto") {}

/** The bytes that are signed for `body`: `UTF8("glanis/v2/" + type + "\n") ‖ JCS(body)`. */
export function signingInput(body: Typed): Uint8Array {
  return concatBytes(utf8Encode(`${SIGNING_DOMAIN}/${body.type}\n`), canonicalBytes(body));
}

/**
 * A bounded set with least-recently-used eviction. Only successful
 * verifications are inserted, so a flood of invalid signatures cannot evict
 * anything, and lookups never return a cached failure.
 */
export class LruSet {
  private readonly entries = new Map<string, true>();
  constructor(readonly capacity: number) {}
  has(key: string): boolean {
    if (!this.entries.has(key)) return false;
    this.entries.delete(key);
    this.entries.set(key, true);
    return true;
  }
  add(key: string): void {
    if (this.entries.has(key)) this.entries.delete(key);
    else if (this.entries.size >= this.capacity) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(key, true);
  }
  get size(): number {
    return this.entries.size;
  }
}

export interface CryptoOptions {
  /** Successful verifications remembered (default 10 000). */
  verifyCacheSize?: number;
}

const fail = (reason: string, message: string): never => {
  throw new CryptoError({ reason, message });
};

function expectLength(bytes: Uint8Array, length: number, what: string): Uint8Array {
  if (bytes.length !== length) fail("invalid-length", `${what} must be ${length} bytes, got ${bytes.length}`);
  return bytes;
}

function decodeSeed(seed: SigningSeed | Uint8Array): Uint8Array {
  return expectLength(typeof seed === "string" ? base64urlDecode(seed) : seed, ML_DSA_87.seedLength, "ML-DSA-87 seed");
}

/** Builds the `Crypto` service on top of one backend. */
export function makeCrypto(backend: CryptoBackend, options: CryptoOptions = {}): CryptoShape {
  const verified = new LruSet(options.verifyCacheSize ?? 10_000);
  const keyIdLabel = utf8Encode(KEY_ID_LABEL);
  const zero = new Uint8Array([0]);

  const keyIdOf = (publicKey: Uint8Array | PublicKey): KeyId => {
    const raw = typeof publicKey === "string" ? base64urlDecode(publicKey) : publicKey;
    const digest = backend.sha384(concatBytes(keyIdLabel, zero, utf8Encode(SIGNATURE_ALGORITHM), zero, raw));
    return base64urlEncode(digest) as KeyId;
  };

  const publicKeyFromSeed = (seed: SigningSeed | Uint8Array): PublicKey =>
    base64urlEncode(backend.mlDsa87PublicKey(decodeSeed(seed))) as PublicKey;

  const verifyMessage = (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean => {
    if (publicKey.length !== ML_DSA_87.publicKeyLength || signature.length !== ML_DSA_87.signatureLength) return false;
    // Keyed by SHA-384(publicKey ‖ sig ‖ M); both fixed-length, so the concatenation is unambiguous.
    const cacheKey = bytesToHex(backend.sha384(concatBytes(publicKey, signature, message)));
    if (verified.has(cacheKey)) return true;
    let ok = false;
    try {
      ok = backend.mlDsa87Verify(publicKey, message, signature);
    } catch {
      ok = false;
    }
    if (ok) verified.add(cacheKey);
    return ok;
  };

  const aad = (bytes: Uint8Array | undefined) => bytes ?? new Uint8Array(0);
  const checkAead = (key: Uint8Array, nonce: Uint8Array) => {
    expectLength(key, AES_256_GCM.keyLength, "AES-256-GCM key");
    expectLength(nonce, AES_256_GCM.nonceLength, "AES-256-GCM nonce");
  };
  const kemSeed = (seed: Uint8Array) => expectLength(seed, ML_KEM_1024.seedLength, "ML-KEM-1024 seed");

  return {
    backend: backend.name,
    hash: (data) => backend.sha384(data),
    hkdf(ikm, salt, info, length) {
      if (info.length > HKDF_SHA_384.maxInfoLength) {
        fail("invalid-length", `HKDF info must be at most ${HKDF_SHA_384.maxInfoLength} bytes`);
      }
      if (!Number.isInteger(length) || length < 1 || length > HKDF_SHA_384.maxLength) {
        fail("invalid-length", `HKDF output must be 1–${HKDF_SHA_384.maxLength} bytes`);
      }
      return backend.hkdfSha384(ikm, salt, info, length);
    },
    randomBytes: (length) => backend.randomBytes(length),
    keyIdOf,
    generateSigningKeyPair(seed) {
      const raw = seed ? decodeSeed(seed) : backend.randomBytes(ML_DSA_87.seedLength);
      return { seed: base64urlEncode(raw) as SigningSeed, publicKey: publicKeyFromSeed(raw) };
    },
    publicKeyFromSeed,
    signMessage: (seed, message) => backend.mlDsa87Sign(decodeSeed(seed), message),
    verifyMessage,
    sign(body, seed) {
      const raw = decodeSeed(seed);
      return {
        alg: SIGNATURE_ALGORITHM,
        keyId: keyIdOf(backend.mlDsa87PublicKey(raw)),
        sig: base64urlEncode(backend.mlDsa87Sign(raw, signingInput(body))),
      };
    },
    verify(body, signature, publicKey) {
      try {
        if ((signature.alg as string) !== SIGNATURE_ALGORITHM) return false;
        const raw = base64urlDecode(publicKey);
        if (raw.length !== ML_DSA_87.publicKeyLength) return false;
        if (keyIdOf(raw) !== signature.keyId) return false;
        return verifyMessage(raw, signingInput(body), base64urlDecode(signature.sig));
      } catch {
        // Undecodable key or signature, or a body that is not canonical JSON.
        return false;
      }
    },
    generateKemKeyPair(seed) {
      // A copy: the pair must not change if the caller clears its own buffer.
      const raw = seed ? kemSeed(seed).slice() : backend.randomBytes(ML_KEM_1024.seedLength);
      return { seed: raw, publicKey: backend.mlKem1024PublicKey(raw) };
    },
    encapsulate: (publicKey) =>
      backend.mlKem1024Encapsulate(expectLength(publicKey, ML_KEM_1024.publicKeyLength, "ML-KEM-1024 public key")),
    decapsulate: (seed, ciphertext) =>
      backend.mlKem1024Decapsulate(
        kemSeed(seed),
        expectLength(ciphertext, ML_KEM_1024.ciphertextLength, "ML-KEM-1024 ciphertext"),
      ),
    aeadEncrypt(key, nonce, plaintext, associated) {
      checkAead(key, nonce);
      return backend.aes256GcmEncrypt(key, nonce, plaintext, aad(associated));
    },
    aeadDecrypt(key, nonce, sealed, associated) {
      checkAead(key, nonce);
      if (sealed.length < AES_256_GCM.tagLength) fail("aead-open", "AES-256-GCM: ciphertext too short");
      try {
        return backend.aes256GcmDecrypt(key, nonce, sealed, aad(associated));
      } catch {
        return fail("aead-open", "AES-256-GCM: authentication failed");
      }
    },
  };
}

// ── Domain helpers over the service ──────────────────────────────────────

/** Sign `body` with one or more keys (a delivery binding needs two). */
export function sign<T extends Typed>(crypto: CryptoShape, body: T, ...seeds: SigningSeed[]): Signed<T> {
  if (seeds.length === 0) fail("no-key", "sign: at least one key is required");
  // The same bound as the `Signed` schema: never produce an envelope the wire would refuse.
  if (seeds.length > 4) fail("too-many-keys", "sign: at most four signatures per object");
  return { body, signatures: seeds.map((seed) => crypto.sign(body, seed)) };
}

/**
 * True when `signed` carries a valid signature by `publicKey`. Any signature
 * with the key's ID may be the valid one: never stops at the first match.
 */
export function isSignedBy<T extends Typed>(
  crypto: CryptoShape,
  signed: Signed<T>,
  publicKey: PublicKey | undefined,
): boolean {
  if (!publicKey) return false;
  let keyId: KeyId;
  try {
    keyId = crypto.keyIdOf(publicKey);
  } catch {
    return false;
  }
  return signed.signatures.some((s) => s.keyId === keyId && crypto.verify(signed.body, s, publicKey));
}

/**
 * Verifies exact stored `signedBytes` (`glanis/v2/<type>\n` ‖ JCS(body)) against `publicKey`
 * without re-canonicalizing from JSON (ADR-0009 §8).
 */
export function verifySignedBytes(
  crypto: CryptoShape,
  signedBytes: Uint8Array,
  signatures: readonly Signature[],
  publicKey: PublicKey | undefined,
): boolean {
  if (!publicKey) return false;
  let rawKey: Uint8Array;
  let keyId: KeyId;
  try {
    rawKey = base64urlDecode(publicKey);
    if (rawKey.length !== ML_DSA_87.publicKeyLength) return false;
    keyId = crypto.keyIdOf(rawKey);
  } catch {
    return false;
  }
  return signatures.some((s) => {
    if ((s.alg as string) !== SIGNATURE_ALGORITHM || s.keyId !== keyId) return false;
    try {
      return crypto.verifyMessage(rawKey, signedBytes, base64urlDecode(s.sig));
    } catch {
      return false;
    }
  });
}

/**
 * Verifies exact `signedBytes` against a candidate list of non-revoked public keys (e.g. active
 * plus retired organization keys, ADR-0010 §1). Returns the matched `KeyId`, or `undefined`.
 */
export function verifySignedBytesWithKeys(
  crypto: CryptoShape,
  signedBytes: Uint8Array,
  signatures: readonly Signature[],
  publicKeys: readonly PublicKey[],
): KeyId | undefined {
  for (const pk of publicKeys) {
    if (verifySignedBytes(crypto, signedBytes, signatures, pk)) {
      return crypto.keyIdOf(pk);
    }
  }
  return undefined;
}

/**
 * Verifies `signed` against a candidate list of non-revoked public keys and returns the matched `KeyId`.
 */
export function isSignedByAny<T extends Typed>(
  crypto: CryptoShape,
  signed: Signed<T>,
  publicKeys: readonly PublicKey[],
): KeyId | undefined {
  let bytes: Uint8Array;
  try {
    bytes = signingInput(signed.body);
  } catch {
    return undefined;
  }
  return verifySignedBytesWithKeys(crypto, bytes, signed.signatures, publicKeys);
}

/**
 * Parses the body JSON out of exact stored `signedBytes` (`glanis/v2/<type>\n` ‖ JCS(body)).
 * Fails if the domain prefix is missing or the JSON is not strict I-JSON.
 */
export function parseSignedBytesBody<T extends Typed>(signedBytes: Uint8Array, expectedType?: string): T {
  const text = utf8Decode(signedBytes);
  const newline = text.indexOf("\n");
  if (newline === -1) fail("invalid-signed-bytes", "Missing signing domain prefix newline");
  const prefix = text.slice(0, newline);
  const expectedPrefix = `${SIGNING_DOMAIN}/`;
  if (!prefix.startsWith(expectedPrefix)) fail("invalid-signed-bytes", `Unexpected signing domain prefix: ${prefix}`);
  const type = prefix.slice(expectedPrefix.length);
  if (expectedType !== undefined && type !== expectedType) {
    fail("invalid-signed-bytes", `Expected signed object type ${expectedType}, got ${type}`);
  }
  const body = parseJson(text.slice(newline + 1)) as T;
  if (!body || typeof body !== "object" || body.type !== type) {
    fail("invalid-signed-bytes", "Signed body type does not match domain prefix");
  }
  return body;
}

/** True for a well-formed ML-DSA-87 public key encoding (2592 bytes, strict base64url). */
export function isValidPublicKey(publicKey: string): publicKey is PublicKey {
  try {
    return base64urlDecode(publicKey).length === ML_DSA_87.publicKeyLength;
  } catch {
    return false;
  }
}

/** SHA-384 of `bytes`, base64url. */
export function digest(crypto: CryptoShape, bytes: Uint8Array): Digest {
  return base64urlEncode(crypto.hash(bytes)) as Digest;
}

/** SHA-384 of the canonical serialization of `value`, base64url. */
export function hashCanonical(crypto: CryptoShape, value: unknown): Digest {
  return digest(crypto, canonicalBytes(value));
}

/** A random, unguessable identifier (UUID v4 layout), from the platform CSPRNG. */
export function newId(): string {
  const b = randomBytes(16);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
