import * as nodeCrypto from "node:crypto";
import { Crypto, type CryptoBackend, type CryptoOptions, type CryptoShape, makeCrypto } from "@glanis/domain";
import * as Layer from "effect/Layer";

/** A plain `Uint8Array` copy, so no `Buffer` (or its shared pool) escapes the layer. */
const bytes = (b: ArrayBuffer | ArrayBufferView): Uint8Array =>
  b instanceof ArrayBuffer
    ? new Uint8Array(b.slice(0))
    : new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

const mlDsaPrivate = (seed: Uint8Array) =>
  nodeCrypto.createPrivateKey({ key: Buffer.from(seed), format: "raw-seed", asymmetricKeyType: "ml-dsa-87" });
const mlKemPrivate = (seed: Uint8Array) =>
  nodeCrypto.createPrivateKey({ key: Buffer.from(seed), format: "raw-seed", asymmetricKeyType: "ml-kem-1024" });

/**
 * Native backend on Node 26's OpenSSL 3.5 (`node:crypto`), verified against
 * `@noble/*` byte for byte in the Phase 0 spike and by the conformance vectors
 * (ADR-0009 §6). ML-DSA-87 signing through OpenSSL is always hedged.
 */
export const nodeBackend: CryptoBackend = {
  name: "node",
  sha384: (data) => bytes(nodeCrypto.createHash("sha384").update(data).digest()),
  hkdfSha384: (ikm, salt, info, length) => bytes(nodeCrypto.hkdfSync("sha384", ikm, salt, info, length)),
  randomBytes: (length) => bytes(nodeCrypto.randomBytes(length)),
  mlDsa87PublicKey: (seed) =>
    bytes(nodeCrypto.createPublicKey(mlDsaPrivate(seed)).export({ format: "raw-public" }) as Buffer),
  mlDsa87Sign: (seed, message) => bytes(nodeCrypto.sign(null, message, mlDsaPrivate(seed))),
  mlDsa87Verify: (publicKey, message, signature) =>
    nodeCrypto.verify(
      null,
      message,
      nodeCrypto.createPublicKey({ key: Buffer.from(publicKey), format: "raw-public", asymmetricKeyType: "ml-dsa-87" }),
      signature,
    ),
  mlKem1024PublicKey: (seed) =>
    bytes(nodeCrypto.createPublicKey(mlKemPrivate(seed)).export({ format: "raw-public" }) as Buffer),
  mlKem1024Encapsulate(publicKey) {
    const key = nodeCrypto.createPublicKey({
      key: Buffer.from(publicKey),
      format: "raw-public",
      asymmetricKeyType: "ml-kem-1024",
    });
    const { sharedKey, ciphertext } = nodeCrypto.encapsulate(key);
    return { sharedSecret: bytes(sharedKey), ciphertext: bytes(ciphertext) };
  },
  mlKem1024Decapsulate: (seed, ciphertext) => bytes(nodeCrypto.decapsulate(mlKemPrivate(seed), ciphertext)),
  aes256GcmEncrypt(key, nonce, plaintext, aad) {
    const cipher = nodeCrypto.createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
    cipher.setAAD(aad);
    return bytes(Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]));
  },
  aes256GcmDecrypt(key, nonce, sealed, aad) {
    const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    return bytes(Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]));
  },
};

export const makeCryptoNode = (options?: CryptoOptions): CryptoShape => makeCrypto(nodeBackend, options);

/**
 * The core's process-wide instance: one verification cache shared by every
 * request. Services reach it through `NodeDeps.crypto`.
 */
export const coreCrypto: CryptoShape = makeCryptoNode();

/** `Crypto` on Node's OpenSSL: the core's layer (ADR-0008 §3). */
export const CryptoNodeLive: Layer.Layer<Crypto> = Layer.sync(Crypto, () => makeCryptoNode());
