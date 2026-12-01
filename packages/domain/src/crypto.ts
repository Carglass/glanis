import * as ed from '@noble/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { sha512 } from '@noble/hashes/sha512';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';

// Wire synchronous SHA-512 so @noble/ed25519 works identically and synchronously
// in both Node.js and browsers with zero I/O.
ed.etc.sha512Sync = (...m: Uint8Array[]) => sha512(ed.etc.concatBytes(...m));

export interface KeyPair {
  keyId: string;
  publicKeyHex: string;
  privateKeyHex: string;
}

/**
 * Deterministic canonical JSON serialization:
 * - Object keys sorted lexicographically (UTF-16 code units)
 * - Undefined object properties omitted
 * - Arrays preserve order
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error('Non-finite numbers cannot be canonically serialized');
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`);
    return '{' + pairs.join(',') + '}';
  }
  throw new Error(`Unsupported value type in canonicalJson: ${typeof value}`);
}

export function sha256Hex(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? utf8ToBytes(input) : input;
  return bytesToHex(sha256(bytes));
}

export function generateKeyPair(keyId?: string): KeyPair {
  const priv = ed.utils.randomPrivateKey();
  const pub = ed.getPublicKey(priv);
  const publicKeyHex = bytesToHex(pub);
  const privateKeyHex = bytesToHex(priv);
  return {
    keyId: keyId ?? `key_${publicKeyHex.slice(0, 12)}`,
    publicKeyHex,
    privateKeyHex,
  };
}

export function keyPairFromSeed(seed: string, keyId?: string): KeyPair {
  const priv = sha256(utf8ToBytes(seed));
  const pub = ed.getPublicKey(priv);
  const publicKeyHex = bytesToHex(pub);
  const privateKeyHex = bytesToHex(priv);
  return {
    keyId: keyId ?? `key_${publicKeyHex.slice(0, 12)}`,
    publicKeyHex,
    privateKeyHex,
  };
}

export function signCanonical(domainTag: string, payload: unknown, privateKeyHex: string): string {
  const message = utf8ToBytes(`${domainTag}:${canonicalJson(payload)}`);
  const sig = ed.sign(message, hexToBytes(privateKeyHex));
  return bytesToHex(sig);
}

export function verifyCanonical(
  domainTag: string,
  payload: unknown,
  signatureHex: string,
  publicKeyHex: string,
): boolean {
  try {
    if (!signatureHex || !publicKeyHex) return false;
    const message = utf8ToBytes(`${domainTag}:${canonicalJson(payload)}`);
    return ed.verify(hexToBytes(signatureHex), message, hexToBytes(publicKeyHex));
  } catch {
    return false;
  }
}
