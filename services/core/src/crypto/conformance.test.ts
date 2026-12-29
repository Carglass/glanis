import { argon2Sync } from "node:crypto";
import { type Argon2idParams, CryptoError, HKDF_SHA_384, makeCryptoNoble, type Typed } from "@glanis/domain";
import { runConformance } from "@glanis/domain/conformance";
import { describe, expect, it } from "vite-plus/test";
import { makeCryptoNode } from "./node";

/** Argon2id on OpenSSL, to compare with `@noble/hashes`. */
const argon2idNodeSync = (password: Uint8Array, salt: Uint8Array, params: Argon2idParams) =>
  new Uint8Array(
    argon2Sync("argon2id", {
      message: password,
      nonce: salt,
      parallelism: params.p,
      tagLength: params.length,
      memory: params.m,
      passes: params.t,
    }),
  );

describe("golden conformance vectors", () => {
  // Argon2id through node:crypto on the Node backend, through @noble/hashes on the noble one.
  for (const [name, crypto, argon2id] of [
    ["node:crypto", makeCryptoNode(), argon2idNodeSync],
    ["@noble/*", makeCryptoNoble(), undefined],
  ] as const) {
    it(`pass on ${name}`, () => {
      const report = runConformance(crypto, argon2id);
      expect(report.failed).toEqual([]);
      expect(report.passed).toBeGreaterThan(100);
      const sets = new Set(report.results.map((r) => r.set));
      for (const set of ["recovery-code", "argon2id", "recovery-keys", "device-keys", "backup", "org-key-chain"]) {
        expect(sets.has(set)).toBe(true);
      }
    });
  }
});

describe("node:crypto and @noble/* interoperate byte for byte", () => {
  const node = makeCryptoNode();
  const noble = makeCryptoNoble();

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
});
