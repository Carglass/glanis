import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { canonicalize } from "./canonical";

/** Hex-encoded Ed25519 public key. The key itself is its identifier. */
export type PublicKey = string;
/** Hex-encoded Ed25519 secret key. Never leaves the device or node that made it. */
export type SecretKey = string;

export interface KeyPair {
  publicKey: PublicKey;
  secretKey: SecretKey;
}

export interface Signature {
  /** Public key of the signer. */
  keyId: PublicKey;
  /** Hex-encoded Ed25519 signature. */
  sig: string;
}

/** Every signed object carries a `type` that is bound into the signature. */
export interface Typed {
  type: string;
}

/**
 * A signed object. The body is signed as canonical JSON, prefixed with a
 * domain-separation tag, so a signature for one object type can never be
 * replayed as another.
 */
export interface Signed<T extends Typed> {
  body: T;
  signatures: Signature[];
}

const SIGNING_DOMAIN = "glanis/v1";

export function generateKeyPair(): KeyPair {
  const secret = ed25519.utils.randomSecretKey();
  return { secretKey: bytesToHex(secret), publicKey: bytesToHex(ed25519.getPublicKey(secret)) };
}

export function publicKeyOf(secretKey: SecretKey): PublicKey {
  return bytesToHex(ed25519.getPublicKey(hexToBytes(secretKey)));
}

export function sha256Hex(data: string): string {
  return bytesToHex(sha256(utf8ToBytes(data)));
}

/** SHA-256 of the canonical serialization of `value`. */
export function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

function signingMessage(body: Typed): Uint8Array {
  return utf8ToBytes(`${SIGNING_DOMAIN}/${body.type}\n${canonicalize(body)}`);
}

function signatureOver(body: Typed, secretKey: SecretKey): Signature {
  const secret = hexToBytes(secretKey);
  return {
    keyId: bytesToHex(ed25519.getPublicKey(secret)),
    sig: bytesToHex(ed25519.sign(signingMessage(body), secret)),
  };
}

/** Sign `body` with one or more keys (a delivery binding needs two). */
export function sign<T extends Typed>(body: T, ...secretKeys: SecretKey[]): Signed<T> {
  if (secretKeys.length === 0) throw new Error("sign: at least one key is required");
  return { body, signatures: secretKeys.map((key) => signatureOver(body, key)) };
}

/** True when `signed` carries a valid signature by `publicKey`. */
export function isSignedBy<T extends Typed>(signed: Signed<T>, publicKey: PublicKey | undefined): boolean {
  if (!publicKey) return false;
  const message = signingMessage(signed.body);
  // Any signature by this key may be the valid one: never stop at the first with a matching key ID.
  return signed.signatures.some((signature) => {
    if (signature.keyId !== publicKey) return false;
    try {
      return ed25519.verify(hexToBytes(signature.sig), message, hexToBytes(publicKey));
    } catch {
      return false;
    }
  });
}

/** A random, unguessable identifier (UUID v4 layout). */
export function newId(): string {
  const b = randomBytes(16);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
