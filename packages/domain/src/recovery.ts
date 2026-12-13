import { argon2id as nobleArgon2id, argon2idAsync as nobleArgon2idAsync } from "@noble/hashes/argon2.js";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Layer from "effect/Layer";
import type { CryptoShape } from "./crypto";
import { utf8Encode } from "./encoding";

/**
 * Patient recovery secrets and the keys derived from them.
 *
 * - `R` is 256 random bits, shown once as a grouped base32 recovery code and never stored.
 * - `Argon2id(R, salt, t = 3, m = 64 MiB, p = 4, 64 bytes)` gives `master`; the parameters are fixed by v1.
 * - `HKDF-SHA-384(master, "glanis/recovery/v1/kem", 64)` seeds `ML-KEM-1024.KeyGen` for `(rpk, rsk)`.
 * - `HKDF-SHA-384(master, "glanis/recovery/v1/psk", 32)` is the pre-shared key mixed into every backup key.
 */

export const RECOVERY_SECRET_LENGTH = 32;
export const RECOVERY_SALT_LENGTH = 16;
export const RECOVERY_PSK_LENGTH = 32;
export const DEVICE_MASTER_KEY_LENGTH = 32;

/** RFC 9106 second recommended setting, fixed for v1 and never read from a file. */
export const ARGON2ID_V1 = { t: 3, m: 64 * 1024, p: 4, length: 64 } as const;
export interface Argon2idParams {
  readonly t: number;
  readonly m: number;
  readonly p: number;
  readonly length: number;
}

export const RECOVERY_KEM_INFO = "glanis/recovery/v1/kem";
export const RECOVERY_PSK_INFO = "glanis/recovery/v1/psk";
export const DEVICE_SQLCIPHER_INFO = "glanis/device/v1/sqlcipher";
export const DEVICE_KEYVAULT_INFO = "glanis/device/v1/keyvault";

export class RecoveryError extends Data.TaggedError("RecoveryError")<{
  readonly reason: "invalid-recovery-code" | "invalid-length" | "argon2id-failed";
  readonly message: string;
}> {}

// ── Argon2id: pluggable ────────────────────────────────────

/**
 * One Argon2id implementation. `m` is in KiB. Native implementations (`node:crypto` `argon2Sync`,
 * a device module) must produce output byte-identical to `@noble/hashes` (checked by the vectors).
 */
export interface Argon2idShape {
  readonly name: string;
  derive(password: Uint8Array, salt: Uint8Array, params: Argon2idParams): Promise<Uint8Array>;
}

export class Argon2id extends Context.Service<Argon2id, Argon2idShape>()("glanis/Argon2id") {}

/** Pure-JavaScript Argon2id, synchronous: the conformance runner's reference path. */
export function argon2idNobleSync(password: Uint8Array, salt: Uint8Array, params: Argon2idParams): Uint8Array {
  return nobleArgon2id(password, salt, { t: params.t, m: params.m, p: params.p, dkLen: params.length });
}

/**
 * Builds a pure-JavaScript Argon2id implementation that yields every `asyncTick` ms so UIs stay
 * responsive (shorter ticks keep frames below the 50 ms long-task threshold on web).
 */
export function makeArgon2idNoble(options: { readonly asyncTick?: number } = {}): Argon2idShape {
  const asyncTick = options.asyncTick ?? 25;
  return {
    name: "noble",
    derive: (password, salt, params) =>
      nobleArgon2idAsync(password, salt, {
        t: params.t,
        m: params.m,
        p: params.p,
        dkLen: params.length,
        asyncTick,
      }),
  };
}

/**
 * The pure-JavaScript fallback. It yields to the event loop while it works, so a UI stays
 * responsive, but it takes about 15 s at the v1 parameters on Hermes: devices use a native module.
 */
export const argon2idNoble: Argon2idShape = makeArgon2idNoble({ asyncTick: 25 });

export const Argon2idNobleLive: Layer.Layer<Argon2id> = Layer.succeed(Argon2id, argon2idNoble);

// ── Recovery code: grouped base32 ────────────────────────────────────────

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** 256 bits as base32 is 52 characters (the last one carries 1 bit and 4 zero bits). */
const CODE_CHARS = Math.ceil((RECOVERY_SECRET_LENGTH * 8) / 5);
const GROUP = 4;

/** Formats `R` as 13 groups of four RFC 4648 base32 characters, e.g. `ABCD-EFGH-…`. */
export function formatRecoveryCode(secret: Uint8Array): string {
  if (secret.length !== RECOVERY_SECRET_LENGTH) {
    throw new RecoveryError({ reason: "invalid-length", message: "A recovery secret is 32 bytes" });
  }
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of secret) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  const groups: string[] = [];
  for (let i = 0; i < out.length; i += GROUP) groups.push(out.slice(i, i + GROUP));
  return groups.join("-");
}

/**
 * Parses a recovery code typed by a person: case, spaces and hyphens are ignored, and `0`, `1` and `8`
 * (not in the alphabet) are read as `O`, `I` and `B`. Anything else, a wrong length, or non-zero
 * padding bits is refused.
 */
export function parseRecoveryCode(code: string): Uint8Array {
  const invalid = (message: string) => new RecoveryError({ reason: "invalid-recovery-code", message });
  const text = code.toUpperCase().replace(/[\s-]/g, "").replace(/0/g, "O").replace(/1/g, "I").replace(/8/g, "B");
  if (text.length !== CODE_CHARS) throw invalid(`A recovery code has ${CODE_CHARS} characters, not ${text.length}`);
  const out = new Uint8Array(RECOVERY_SECRET_LENGTH);
  let buffer = 0;
  let bits = 0;
  let n = 0;
  for (const ch of text) {
    const v = BASE32.indexOf(ch);
    if (v === -1) throw invalid(`"${ch}" is not part of a recovery code`);
    buffer = ((buffer << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out[n++] = (buffer >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  if ((buffer & ((1 << bits) - 1)) !== 0) throw invalid("The recovery code does not end correctly");
  return out;
}

// ── Derivations ──────────────────────────────────────────────────────────

const EMPTY = new Uint8Array(0);

export interface RecoveryKeys {
  /** `ML-KEM-1024` public key `rpk`: the device keeps it to make backups without the code. */
  readonly publicKey: Uint8Array;
  /** The 64-byte `ML-KEM-1024` seed that gives `rsk`: never stored. */
  readonly kemSeed: Uint8Array;
  /** Mixed into every backup key, as in HPKE's PSK mode: kept in the vault, never in a backup. */
  readonly psk: Uint8Array;
}

/** `(rpk, rsk seed, psk)` from Argon2id's 64-byte `master` (everything after the slow step). */
export function recoveryKeysFromMaster(crypto: CryptoShape, master: Uint8Array): RecoveryKeys {
  if (master.length !== ARGON2ID_V1.length) {
    throw new RecoveryError({ reason: "invalid-length", message: "The recovery master secret is 64 bytes" });
  }
  const kemSeed = crypto.hkdf(master, EMPTY, utf8Encode(RECOVERY_KEM_INFO), 64);
  const psk = crypto.hkdf(master, EMPTY, utf8Encode(RECOVERY_PSK_INFO), RECOVERY_PSK_LENGTH);
  return { publicKey: crypto.generateKemKeyPair(kemSeed).publicKey, kemSeed, psk };
}

/** Runs Argon2id at the v1 parameters, then derives the recovery keys. */
export async function deriveRecoveryKeys(
  crypto: CryptoShape,
  argon2: Argon2idShape,
  secret: Uint8Array,
  salt: Uint8Array,
): Promise<RecoveryKeys> {
  if (secret.length !== RECOVERY_SECRET_LENGTH || salt.length !== RECOVERY_SALT_LENGTH) {
    throw new RecoveryError({ reason: "invalid-length", message: "Recovery secret or salt has the wrong length" });
  }
  let master: Uint8Array;
  try {
    master = await argon2.derive(secret, salt, ARGON2ID_V1);
  } catch (e) {
    throw new RecoveryError({ reason: "argon2id-failed", message: `Argon2id failed: ${String(e)}` });
  }
  return recoveryKeysFromMaster(crypto, master);
}

/** The working keys derived from the device master key. */
export interface DeviceKeys {
  /** Raw SQLCipher key: `PRAGMA key = "x'<hex>'"`. */
  readonly sqlcipher: Uint8Array;
  /** AES-256-GCM key that encrypts the `KeyVault` seeds. */
  readonly keyVault: Uint8Array;
}

export function deriveDeviceKeys(crypto: CryptoShape, dmk: Uint8Array): DeviceKeys {
  if (dmk.length !== DEVICE_MASTER_KEY_LENGTH) {
    throw new RecoveryError({ reason: "invalid-length", message: "The device master key is 32 bytes" });
  }
  return {
    sqlcipher: crypto.hkdf(dmk, EMPTY, utf8Encode(DEVICE_SQLCIPHER_INFO), 32),
    keyVault: crypto.hkdf(dmk, EMPTY, utf8Encode(DEVICE_KEYVAULT_INFO), 32),
  };
}
