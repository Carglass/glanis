/**
 * Byte encodings used on the wire. Hand-written rather than
 * built on `atob`, `TextEncoder` or `Uint8Array.fromBase64`, so every runtime
 * (Node, browsers, Hermes) accepts and rejects exactly the same inputs.
 */

import * as Data from "effect/Data";

/** A value that is not a valid encoding. `reason` is a stable, language-neutral code used by the vectors. */
export class EncodingError extends Data.TaggedError("EncodingError")<{
  readonly reason: string;
  readonly message: string;
}> {
  constructor(reason: string, message: string) {
    super({ reason, message });
  }
}

const B64U = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64U_INDEX = new Int16Array(128).fill(-1);
for (let i = 0; i < B64U.length; i++) B64U_INDEX[B64U.charCodeAt(i)] = i;

/** Base64url without padding (RFC 4648 §5). */
export function base64urlEncode(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    out +=
      B64U[n >> 18] + (B64U[(n >> 12) & 63] as string) + (B64U[(n >> 6) & 63] as string) + (B64U[n & 63] as string);
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = (bytes[i] as number) << 16;
    out += (B64U[n >> 18] as string) + (B64U[(n >> 12) & 63] as string);
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
    out += (B64U[n >> 18] as string) + (B64U[(n >> 12) & 63] as string) + (B64U[(n >> 6) & 63] as string);
  }
  return out;
}

/**
 * Strict base64url decoding: no padding, nothing outside the alphabet, no
 * impossible length, and the unused trailing bits must be zero, so every byte
 * string has exactly one accepted encoding.
 */
export function base64urlDecode(text: string): Uint8Array {
  if (text.length % 4 === 1) throw new EncodingError("base64url-length", "base64url: impossible length");
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x3d) throw new EncodingError("base64url-padding", "base64url: padding is not allowed");
    const v = c < 128 ? (B64U_INDEX[c] as number) : -1;
    if (v < 0) throw new EncodingError("base64url-character", `base64url: invalid character at ${i}`);
    acc = ((acc << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  if ((acc & ((1 << bits) - 1)) !== 0) {
    throw new EncodingError("base64url-trailing-bits", "base64url: non-zero trailing bits");
  }
  return out;
}

export function isBase64url(text: string, byteLength?: number): boolean {
  try {
    const bytes = base64urlDecode(text);
    return byteLength === undefined || bytes.length === byteLength;
  } catch {
    return false;
  }
}

const HEX = "0123456789abcdef";

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += (HEX[b >> 4] as string) + (HEX[b & 15] as string);
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) throw new EncodingError("hex", "hex: invalid input");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** Concatenates without spreading `parts` into call arguments, so millions of small slices are safe. */
export function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export const concatBytes = (...parts: Uint8Array[]): Uint8Array => joinBytes(parts);

/** Constant-time byte-slice equality. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

/**
 * UTF-8 encoding of a well-formed string. A lone surrogate is an error, never
 * replaced with U+FFFD as `TextEncoder` does.
 */
export function utf8Encode(text: string): Uint8Array {
  const len = text.length;
  let out = new Uint8Array(len);
  let o = 0;
  for (let i = 0; i < len; i++) {
    let cp = text.charCodeAt(i);
    if (cp < 0x80) {
      out[o++] = cp;
      continue;
    }
    // Grow on first non-ASCII code unit so worst-case 3 bytes per remaining UTF-16 code unit fits.
    if (out.length < o + (len - i) * 3) {
      const grown = new Uint8Array(o + (len - i) * 3);
      grown.set(out.subarray(0, o));
      out = grown;
    }
    if (cp >= 0xd800 && cp <= 0xdfff) {
      const next = text.charCodeAt(i + 1);
      if (cp > 0xdbff || !(next >= 0xdc00 && next <= 0xdfff)) {
        throw new EncodingError("lone-surrogate", `utf8: lone surrogate at ${i}`);
      }
      cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
      i++;
    }
    if (cp < 0x800) {
      out[o++] = 0xc0 | (cp >> 6);
      out[o++] = 0x80 | (cp & 63);
    } else if (cp < 0x10000) {
      out[o++] = 0xe0 | (cp >> 12);
      out[o++] = 0x80 | ((cp >> 6) & 63);
      out[o++] = 0x80 | (cp & 63);
    } else {
      out[o++] = 0xf0 | (cp >> 18);
      out[o++] = 0x80 | ((cp >> 12) & 63);
      out[o++] = 0x80 | ((cp >> 6) & 63);
      out[o++] = 0x80 | (cp & 63);
    }
  }
  return o === out.length ? out : out.slice(0, o);
}

/**
 * Strict UTF-8 decoding (RFC 3629): overlong forms, encoded surrogates, code
 * points above U+10FFFF and truncated sequences are rejected.
 */
export function utf8Decode(bytes: Uint8Array): string {
  const len = bytes.length;
  const units: number[] = [];
  let out = "";
  const flush = () => {
    if (units.length === 0) return;
    out += String.fromCharCode(...units);
    units.length = 0;
  };
  const fail = (i: number): never => {
    throw new EncodingError("invalid-utf8", `utf8: invalid byte sequence at ${i}`);
  };
  for (let i = 0; i < len;) {
    const b0 = bytes[i] as number;
    if (b0 < 0x80) {
      // Fast path for contiguous ASCII runs (JSON syntax, keys, base64url signatures/keys).
      const start = i;
      const limit = Math.min(len, start + 4096);
      i++;
      while (i < limit && (bytes[i] as number) < 0x80) i++;
      if (units.length > 0) flush();
      out += String.fromCharCode.apply(null, bytes.subarray(start, i) as unknown as number[]);
      continue;
    }
    let cp: number;
    let n: number;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      cp = b0 & 0x1f;
      n = 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      cp = b0 & 0x0f;
      n = 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      cp = b0 & 0x07;
      n = 4;
    } else {
      return fail(i);
    }
    if (i + n > len) fail(i);
    for (let k = 1; k < n; k++) {
      const b = bytes[i + k] as number;
      if ((b & 0xc0) !== 0x80) fail(i);
      cp = (cp << 6) | (b & 0x3f);
    }
    if ((n === 3 && (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff))) || (n === 4 && (cp < 0x10000 || cp > 0x10ffff))) {
      fail(i);
    }
    if (cp >= 0x10000) {
      units.push(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff));
    } else {
      units.push(cp);
    }
    if (units.length >= 4096) flush();
    i += n;
  }
  flush();
  return out;
}

export function uint32be(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}
