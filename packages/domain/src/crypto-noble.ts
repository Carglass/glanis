import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha384 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import * as Layer from "effect/Layer";
import { Crypto, type CryptoBackend, type CryptoOptions, type CryptoShape, makeCrypto } from "./crypto";

/**
 * Pure-JavaScript backend on `@noble/*` (ADR-0009 §6): runs on Node, browsers
 * and Hermes. Randomness comes from `crypto.getRandomValues`.
 */
export const nobleBackend: CryptoBackend = {
  name: "noble",
  sha384: (data) => sha384(data),
  hkdfSha384: (ikm, salt, info, length) => hkdf(sha384, ikm, salt, info, length),
  randomBytes: (length) => randomBytes(length),
  mlDsa87PublicKey: (seed) => ml_dsa87.keygen(seed).publicKey,
  mlDsa87Sign: (seed, message) => ml_dsa87.sign(message, ml_dsa87.keygen(seed).secretKey),
  mlDsa87Verify: (publicKey, message, signature) => ml_dsa87.verify(signature, message, publicKey),
  mlKem1024PublicKey: (seed) => ml_kem1024.keygen(seed).publicKey,
  mlKem1024Encapsulate(publicKey) {
    const { sharedSecret, cipherText } = ml_kem1024.encapsulate(publicKey);
    return { sharedSecret, ciphertext: cipherText };
  },
  mlKem1024Decapsulate: (seed, ciphertext) => ml_kem1024.decapsulate(ciphertext, ml_kem1024.keygen(seed).secretKey),
  aes256GcmEncrypt: (key, nonce, plaintext, aad) => gcm(key, nonce, aad).encrypt(plaintext),
  aes256GcmDecrypt: (key, nonce, sealed, aad) => gcm(key, nonce, aad).decrypt(sealed),
};

export const makeCryptoNoble = (options?: CryptoOptions): CryptoShape => makeCrypto(nobleBackend, options);

/** `Crypto` on `@noble/*`: browsers, Hermes, and anywhere `node:crypto` is unavailable. */
export const CryptoNobleLive: Layer.Layer<Crypto> = Layer.sync(Crypto, () => makeCryptoNoble());
