import {
  Crypto,
  CryptoError,
  CryptoNobleLive,
  HKDF_SHA_384,
  makeCryptoNoble,
  signingInput,
  type Typed,
} from "@glanis/domain";
import { runConformance } from "@glanis/domain/conformance";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { argon2idNodeSync } from "./argon2";
import { CryptoNodeLive, makeCryptoNode } from "./node";

describe("golden conformance vectors (ADR-0009 §7)", () => {
  for (const [name, layer] of [
    ["CryptoNodeLive", CryptoNodeLive],
    ["CryptoNobleLive", CryptoNobleLive],
  ] as const) {
    it(`pass on ${name}, resolved through the Crypto service`, () => {
      const program = Effect.gen(function* () {
        const crypto = yield* Crypto;
        // Argon2id through node:crypto on the Node layer, through @noble/hashes on the noble one.
        return runConformance(crypto, undefined, name === "CryptoNodeLive" ? { argon2id: argon2idNodeSync } : {});
      });
      const report = Effect.runSync(program.pipe(Effect.provide(layer)));
      expect(report.failed).toEqual([]);
      expect(report.passed).toBeGreaterThan(100);
      const sets = new Set(report.results.map((r) => r.set));
      for (const set of ["recovery-code", "argon2id", "recovery-keys", "device-keys", "backup", "org-key-chain"]) {
        expect(sets.has(set)).toBe(true);
      }
    });
  }
});

describe("CryptoNodeLive and CryptoNobleLive interoperate byte for byte", () => {
  const node = makeCryptoNode();
  const noble = makeCryptoNoble();

  it("derive identical keys and key IDs from the same seeds", () => {
    for (let i = 0; i < 5; i++) {
      const seed = node.randomBytes(32);
      const a = node.generateSigningKeyPair(seed);
      expect(noble.generateSigningKeyPair(seed)).toEqual(a);
      expect(noble.keyIdOf(a.publicKey)).toBe(node.keyIdOf(a.publicKey));
      const kemSeed = node.randomBytes(64);
      expect(noble.generateKemKeyPair(kemSeed).publicKey).toEqual(node.generateKemKeyPair(kemSeed).publicKey);
    }
  });

  it("accept and refuse the same HKDF inputs", () => {
    const ikm = new Uint8Array(32).fill(7);
    const salt = new Uint8Array(48);
    const atLimit = new Uint8Array(HKDF_SHA_384.maxInfoLength).fill(1);
    expect(noble.hkdf(ikm, salt, atLimit, 64)).toEqual(node.hkdf(ikm, salt, atLimit, 64));
    expect(noble.hkdf(ikm, salt, atLimit, HKDF_SHA_384.maxLength)).toEqual(
      node.hkdf(ikm, salt, atLimit, HKDF_SHA_384.maxLength),
    );
    for (const c of [noble, node]) {
      expect(() => c.hkdf(ikm, salt, new Uint8Array(HKDF_SHA_384.maxInfoLength + 1), 32)).toThrow(CryptoError);
      expect(() => c.hkdf(ikm, salt, atLimit, HKDF_SHA_384.maxLength + 1)).toThrow(CryptoError);
    }
  });

  it("verify each other's signatures, in both directions", () => {
    const keys = node.generateSigningKeyPair();
    const body: Typed = { type: "interop", note: "é😀", n: 1.5 } as Typed;
    expect(noble.verify(body, node.sign(body, keys.seed), keys.publicKey)).toBe(true);
    expect(node.verify(body, noble.sign(body, keys.seed), keys.publicKey)).toBe(true);
    expect(node.verify({ ...body, n: 2 } as Typed, noble.sign(body, keys.seed), keys.publicKey)).toBe(false);
  });

  it("encapsulate and decapsulate across libraries, in both directions", () => {
    const kp = node.generateKemKeyPair();
    const a = node.encapsulate(kp.publicKey);
    expect(noble.decapsulate(kp.seed, a.ciphertext)).toEqual(a.sharedSecret);
    const b = noble.encapsulate(kp.publicKey);
    expect(node.decapsulate(kp.seed, b.ciphertext)).toEqual(b.sharedSecret);
  });

  it("agree on SHA-384, HKDF-SHA-384 and AES-256-GCM", () => {
    const data = node.randomBytes(1000);
    expect(noble.hash(data)).toEqual(node.hash(data));
    expect(noble.hkdf(data, data.slice(0, 16), data.slice(0, 8), 64)).toEqual(
      node.hkdf(data, data.slice(0, 16), data.slice(0, 8), 64),
    );
    const key = node.randomBytes(32);
    const nonce = node.randomBytes(12);
    const sealed = node.aeadEncrypt(key, nonce, data, data.slice(0, 5));
    expect(noble.aeadEncrypt(key, nonce, data, data.slice(0, 5))).toEqual(sealed);
    expect(noble.aeadDecrypt(key, nonce, sealed, data.slice(0, 5))).toEqual(data);
  });

  it("refuse a signature whose ML-DSA bytes are valid but whose message is another type", () => {
    const keys = node.generateSigningKeyPair();
    const sig = node.signMessage(keys.seed, signingInput({ type: "grant" }));
    expect(
      noble.verifyMessage(Buffer.from(keys.publicKey, "base64url"), signingInput({ type: "revocation" }), sig),
    ).toBe(false);
  });
});
